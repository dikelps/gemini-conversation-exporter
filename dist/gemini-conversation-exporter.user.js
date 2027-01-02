// ==UserScript==
// @name         Gemini Conversation Exporter
// @namespace    local.gemini-web-exporter
// @version      0.1.8
// @description  Export the current Gemini conversation as validated Markdown using Gemini's own paginated history data.
// @author       dikelps
// @license      MIT
// @homepageURL  https://github.com/dikelps/gemini-conversation-exporter
// @supportURL   https://github.com/dikelps/gemini-conversation-exporter/issues
// @match        https://gemini.google.com/*
// @match        https://gemini.google.com/app
// @match        https://gemini.google.com/app/*
// @match        https://gemini.google.com/u/*/app
// @match        https://gemini.google.com/u/*/app/*
// @run-at       document-idle
// @grant        unsafeWindow
// @grant        GM_getValue
// @grant        GM_setValue
// @sandbox      JavaScript
// @noframes
// ==/UserScript==

(function initializeGeminiExporterCore(root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.GeminiWebExporterCore = api;
  }
})(
  typeof globalThis !== "undefined" ? globalThis : this,
  function createGeminiExporterCore() {
    "use strict";

    const HISTORY_RPC_ID = "hNvQHb";

    function invariant(condition, message) {
      if (!condition) {
        throw new Error(message);
      }
    }

    function parseJsonLines(rawResponse) {
      invariant(
        typeof rawResponse === "string" && rawResponse.length > 0,
        "Gemini returned an empty history response.",
      );

      const withoutXssiPrefix = rawResponse.replace(/^\)\]\}'\r?\n?/, "");
      const parsedLines = [];

      for (const rawLine of withoutXssiPrefix.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^\d+$/.test(line)) {
          continue;
        }

        try {
          parsedLines.push(JSON.parse(line));
        } catch {
          // Batchexecute length markers and transport metadata are not payloads.
        }
      }

      invariant(
        parsedLines.length > 0,
        "Gemini's history response did not contain any JSON payloads.",
      );

      return parsedLines;
    }

    function findRpcPayload(value, rpcId) {
      if (!Array.isArray(value)) {
        return null;
      }

      if (
        value[0] === "wrb.fr" &&
        value[1] === rpcId &&
        typeof value[2] === "string"
      ) {
        return value[2];
      }

      for (const child of value) {
        const match = findRpcPayload(child, rpcId);
        if (match !== null) {
          return match;
        }
      }

      return null;
    }

    function parseBatchexecuteResponse(rawResponse, rpcId = HISTORY_RPC_ID) {
      const chunks = parseJsonLines(rawResponse);

      for (const chunk of chunks) {
        const encodedPayload = findRpcPayload(chunk, rpcId);
        if (encodedPayload === null) {
          continue;
        }

        try {
          return JSON.parse(encodedPayload);
        } catch (error) {
          throw new Error(
            `Gemini returned malformed JSON for history RPC ${rpcId}: ${error.message}`,
          );
        }
      }

      throw new Error(
        `Gemini's response did not contain history RPC ${rpcId}. The private API may have changed.`,
      );
    }

    function parseHistoryPage(rawResponse) {
      const payload = parseBatchexecuteResponse(rawResponse, HISTORY_RPC_ID);

      invariant(
        Array.isArray(payload) && Array.isArray(payload[0]),
        "Gemini returned an unrecognized history payload.",
      );

      const cursor =
        typeof payload[1] === "string" && payload[1].length > 0
          ? payload[1]
          : null;

      return {
        rawTurns: payload[0],
        cursor,
      };
    }

    async function collectHistoryPages(
      fetchPage,
      { maxPages = 200 } = {},
    ) {
      invariant(typeof fetchPage === "function", "fetchPage must be a function.");

      const pages = [];
      const seenCursors = new Set();
      let cursor = null;

      for (let pageNumber = 0; pageNumber < maxPages; pageNumber += 1) {
        const rawResponse = await fetchPage(cursor, pageNumber);
        const page =
          typeof rawResponse === "string"
            ? parseHistoryPage(rawResponse)
            : rawResponse;

        invariant(
          page && Array.isArray(page.rawTurns),
          `Gemini history page ${pageNumber + 1} was invalid.`,
        );

        pages.push(page);

        if (!page.cursor) {
          return {
            pages,
            rawTurnsNewestFirst: pages.flatMap(
              (historyPage) => historyPage.rawTurns,
            ),
          };
        }

        invariant(
          page.rawTurns.length > 0,
          "Gemini returned a continuation cursor with no turns.",
        );
        invariant(
          !seenCursors.has(page.cursor),
          "Gemini repeated a history cursor; export stopped to avoid duplicate turns.",
        );

        seenCursors.add(page.cursor);
        cursor = page.cursor;
      }

      throw new Error(
        `Export exceeded ${maxPages} history pages. Stopped instead of producing a potentially incomplete file.`,
      );
    }

    function timestampToIso(timestampTuple) {
      if (
        !Array.isArray(timestampTuple) ||
        !Number.isFinite(Number(timestampTuple[0]))
      ) {
        return null;
      }

      const seconds = Number(timestampTuple[0]);
      const nanoseconds = Number(timestampTuple[1] || 0);
      const milliseconds = seconds * 1000 + nanoseconds / 1_000_000;
      const date = new Date(milliseconds);

      return Number.isNaN(date.getTime()) ? null : date.toISOString();
    }

    function extractUserAttachments(rawTurn) {
      const groups = rawTurn?.[2]?.[0]?.[4];
      if (!Array.isArray(groups)) {
        return [];
      }

      const attachments = [];
      for (const group of groups) {
        // Index 3 holds files attached on this turn; index 4 carries prior thread files.
        const turnFiles = group?.[3];
        if (!Array.isArray(turnFiles)) {
          continue;
        }

        for (const file of turnFiles) {
          if (
            Array.isArray(file) &&
            typeof file[2] === "string" &&
            file[2].trim().length > 0
          ) {
            attachments.push({
              name: file[2].trim(),
              mimeType:
                typeof file[11] === "string" && file[11].trim().length > 0
                  ? file[11].trim()
                  : null,
            });
          }
        }
      }

      return attachments;
    }

    function formatAttachmentsMarkdown(attachments) {
      if (!Array.isArray(attachments) || attachments.length === 0) {
        return "";
      }

      const labels = attachments.map((item) =>
        item.mimeType ? `${item.name} (${item.mimeType})` : item.name,
      );
      return `*[Attached: ${labels.join(", ")}]*`;
    }

    function hasTextContent(candidate) {
      return (
        Array.isArray(candidate) &&
        typeof candidate?.[1]?.[0] === "string" &&
        candidate[1][0].trim().length > 0
      );
    }

    function isEmptyStoppedCandidate(rawTurn, candidate) {
      return (
        rawTurn?.[3]?.[10] === true &&
        Array.isArray(candidate) &&
        typeof candidate[0] === "string" &&
        Array.isArray(candidate[1]) &&
        candidate[1].length > 0 &&
        candidate[1].every(
          (part) => typeof part === "string" && part.trim().length === 0,
        )
      );
    }

    function extractSelectedCandidate(rawTurn) {
      const candidates = rawTurn?.[3]?.[0];
      if (!Array.isArray(candidates)) {
        return null;
      }

      const preferredCandidateId =
        typeof rawTurn?.[3]?.[3] === "string" ? rawTurn[3][3] : null;

      if (preferredCandidateId) {
        const preferred = candidates.find(
          (candidate) =>
            Array.isArray(candidate) &&
            candidate[0] === preferredCandidateId &&
            (hasTextContent(candidate) ||
              isEmptyStoppedCandidate(rawTurn, candidate)),
        );
        if (preferred) {
          return preferred;
        }
      }

      return (
        candidates.find((candidate) => hasTextContent(candidate)) ||
        candidates.find((candidate) =>
          isEmptyStoppedCandidate(rawTurn, candidate),
        ) ||
        null
      );
    }

    function extractTurn(rawTurn, sourceIndex) {
      invariant(
        Array.isArray(rawTurn),
        `Gemini turn ${sourceIndex + 1} was not an array.`,
      );

      const rawUserText = rawTurn?.[2]?.[0]?.[0];
      const userMarkdown = typeof rawUserText === "string" ? rawUserText : "";
      const userAttachments = extractUserAttachments(rawTurn);
      const userAttachmentOnly =
        typeof rawUserText === "string" &&
        userMarkdown.trim().length === 0 &&
        userAttachments.length > 0;

      const candidate = extractSelectedCandidate(rawTurn);
      const assistantMarkdown = candidate?.[1]?.[0];
      const assistantStopped =
        rawTurn?.[3]?.[10] === true && candidate !== null;

      return {
        conversationId:
          typeof rawTurn?.[0]?.[0] === "string"
            ? rawTurn[0][0]
            : rawTurn?.[1]?.[0] || null,
        responseId:
          typeof rawTurn?.[0]?.[1] === "string" ? rawTurn[0][1] : null,
        parentResponseId:
          typeof rawTurn?.[1]?.[1] === "string" ? rawTurn[1][1] : null,
        candidateId:
          typeof candidate?.[0] === "string"
            ? candidate[0]
            : rawTurn?.[3]?.[3] || null,
        parentCandidateId:
          typeof rawTurn?.[1]?.[2] === "string" ? rawTurn[1][2] : null,
        userMarkdown,
        userAttachments,
        userAttachmentOnly,
        assistantMarkdown:
          typeof assistantMarkdown === "string" ? assistantMarkdown : "",
        assistantStopped,
        timestamp: timestampToIso(rawTurn?.[4]),
        sourceIndex,
      };
    }

    function historyToChronologicalTurns(rawTurnsNewestFirst) {
      invariant(
        Array.isArray(rawTurnsNewestFirst),
        "Gemini history turns were missing.",
      );

      const seenResponseIds = new Set();
      const uniqueNewestFirst = [];

      rawTurnsNewestFirst.forEach((rawTurn, sourceIndex) => {
        const turn = extractTurn(rawTurn, sourceIndex);
        const dedupeKey =
          turn.responseId ||
          `${turn.timestamp || "unknown"}\u0000${turn.userMarkdown}\u0000${turn.assistantMarkdown}`;

        if (seenResponseIds.has(dedupeKey)) {
          return;
        }

        seenResponseIds.add(dedupeKey);
        uniqueNewestFirst.push(turn);
      });

      return uniqueNewestFirst.reverse();
    }

    function countOccurrences(text, expression) {
      return (text.match(expression) || []).length;
    }

    function fnv1a(text) {
      let hash = 0x811c9dc5;

      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
      }

      return (hash >>> 0).toString(16).padStart(8, "0");
    }

    function validateConversation(turns) {
      invariant(Array.isArray(turns), "Exported turns were missing.");
      invariant(turns.length > 0, "Gemini returned no conversation turns.");

      const missing = [];
      const stoppedTurns = [];
      const attachmentOnlyUserTurns = [];
      const responseIds = new Set();
      const duplicateResponseIds = [];
      const bodyFingerprints = new Set();
      const duplicateBodies = [];
      const chainBreaks = [];
      const timestampRegressions = [];
      const markdownWarnings = [];

      turns.forEach((turn, index) => {
        if (turn.userAttachmentOnly) {
          attachmentOnlyUserTurns.push(index + 1);
        }
        if (!turn.userMarkdown.trim() && !turn.userAttachmentOnly) {
          missing.push(`turn ${index + 1} user message`);
        }
        if (turn.assistantStopped) {
          stoppedTurns.push(index + 1);
        }
        if (!turn.assistantMarkdown.trim() && !turn.assistantStopped) {
          missing.push(`turn ${index + 1} Gemini response`);
        }

        if (turn.responseId) {
          if (responseIds.has(turn.responseId)) {
            duplicateResponseIds.push(turn.responseId);
          }
          responseIds.add(turn.responseId);
        }

        const userSignature =
          turn.userMarkdown ||
          (turn.userAttachmentOnly && Array.isArray(turn.userAttachments)
            ? turn.userAttachments.map((item) => item.name).join("\u0002")
            : "");
        const assistantSignature =
          turn.assistantMarkdown || (turn.assistantStopped ? "[stopped]" : "");
        const bodyFingerprint = fnv1a(
          `${userSignature}\u0000${assistantSignature}`,
        );
        if (bodyFingerprints.has(bodyFingerprint)) {
          duplicateBodies.push(index + 1);
        }
        bodyFingerprints.add(bodyFingerprint);

        if (index > 0) {
          const previous = turns[index - 1];
          if (
            turn.parentResponseId &&
            previous.responseId &&
            turn.parentResponseId !== previous.responseId
          ) {
            chainBreaks.push({
              turn: index + 1,
              expectedParent: previous.responseId,
              actualParent: turn.parentResponseId,
            });
          }

          if (
            turn.timestamp &&
            previous.timestamp &&
            Date.parse(turn.timestamp) < Date.parse(previous.timestamp)
          ) {
            timestampRegressions.push(index + 1);
          }
        }

        for (const [role, markdown] of [
          ["user", turn.userMarkdown],
          ["Gemini", turn.assistantMarkdown],
        ]) {
          if (countOccurrences(markdown, /```/g) % 2 !== 0) {
            markdownWarnings.push(
              `turn ${index + 1} ${role} text has an unbalanced code fence`,
            );
          }

          if (countOccurrences(markdown, /\$\$/g) % 2 !== 0) {
            markdownWarnings.push(
              `turn ${index + 1} ${role} text has an unbalanced display-math delimiter`,
            );
          }
        }
      });

      invariant(
        missing.length === 0,
        `Export stopped because content was missing: ${missing.join(", ")}.`,
      );
      invariant(
        duplicateResponseIds.length === 0,
        "Export stopped because Gemini returned duplicate response IDs.",
      );
      if (chainBreaks.length > 0) {
        throw new Error(
          `Export stopped because the active conversation branch was discontinuous at turn ${chainBreaks[0].turn}.`,
        );
      }

      const fingerprint = fnv1a(
        turns
          .map((turn) => {
            const userPart =
              turn.userMarkdown ||
              (turn.userAttachmentOnly && Array.isArray(turn.userAttachments)
                ? turn.userAttachments.map((item) => item.name).join("\u0002")
                : "");
            const assistantPart =
              turn.assistantMarkdown ||
              (turn.assistantStopped ? "[stopped]" : "");
            return `${turn.responseId || ""}\u0000${userPart}\u0000${assistantPart}`;
          })
          .join("\u0001"),
      );

      return {
        turnCount: turns.length,
        stoppedTurns,
        attachmentOnlyUserTurns,
        duplicateBodies,
        timestampRegressions,
        markdownWarnings,
        fingerprint,
      };
    }

    function normalizeBlock(markdown) {
      return String(markdown)
        .replace(/\r\n?/g, "\n")
        .replace(/^\n+|\n+$/g, "");
    }

    function escapeMarkdownLinkDestination(url) {
      return String(url).replace(/[()\\]/g, "\\$&");
    }

    function turnPreview(markdown, maxLength = 72) {
      const plainText = normalizeBlock(markdown)
        .replace(/<!--[\s\S]*?-->/g, " ")
        .replace(/```[^\n]*\n?/g, " ")
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/<[^>]+>/g, " ")
        .replace(/[`*_~#$>|]/g, " ")
        .replace(/^\s*(?:[-+*]|\d+[.)])\s+/gm, "")
        .replace(/\s+/g, " ")
        .replace(/\s+([,.;:!?])/g, "$1")
        .trim();

      if (plainText.length <= maxLength) {
        return plainText;
      }

      const candidate = plainText.slice(0, maxLength + 1);
      const lastSpace = candidate.lastIndexOf(" ");
      const clipped =
        lastSpace >= Math.floor(maxLength * 0.6)
          ? candidate.slice(0, lastSpace)
          : plainText.slice(0, maxLength);

      return `${clipped.trimEnd()}…`;
    }

    function escapeMarkdownLinkText(text) {
      return String(text).replace(/([\\[\]])/g, "\\$1");
    }

    function renderMarkdown({
      title,
      sourceUrl,
      conversationId,
      exportedAt,
      turns,
      diagnostics,
      includeMetadata = true,
      includeOutline = true,
    }) {
      invariant(Array.isArray(turns) && turns.length > 0, "No turns to render.");

      const safeTitle = normalizeBlock(title || "Gemini conversation").replace(
        /\n+/g,
        " ",
      );
      const lines = [`# ${safeTitle}`, ""];

      if (includeMetadata) {
        lines.push(
          `> Source: [Google Gemini](${escapeMarkdownLinkDestination(sourceUrl)})`,
          `> Exported: ${exportedAt}`,
          `> Conversation: ${conversationId}`,
          `> Turns: ${turns.length}`,
          `> Validation fingerprint: \`${diagnostics.fingerprint}\``,
        );

        if (diagnostics?.stoppedTurns?.length > 0) {
          lines.push(
            `> Stopped responses: ${diagnostics.stoppedTurns.length} (turns ${diagnostics.stoppedTurns.join(", ")})`,
          );
        }
        if (diagnostics?.attachmentOnlyUserTurns?.length > 0) {
          lines.push(
            `> Attachment-only prompts: ${diagnostics.attachmentOnlyUserTurns.length} (turns ${diagnostics.attachmentOnlyUserTurns.join(", ")})`,
          );
        }

        lines.push("");
      }

      if (includeOutline) {
        lines.push("## Conversation outline", "");
        turns.forEach((turn, index) => {
          const number = index + 1;
          const preview =
            turnPreview(turn.userMarkdown) ||
            (turn.userAttachmentOnly && Array.isArray(turn.userAttachments)
              ? turnPreview(
                  `Attached: ${turn.userAttachments.map((item) => item.name).join(", ")}`,
                )
              : "");
          const label = preview
            ? `Turn ${number} — ${preview}`
            : `Turn ${number}`;

          lines.push(
            `${number}. [${escapeMarkdownLinkText(label)}](#turn-${number})`,
          );
        });
        lines.push("");
      }

      turns.forEach((turn, index) => {
        if (index > 0) {
          lines.push("---", "");
        }

        if (includeMetadata) {
          const commentParts = [
            `turn=${index + 1}`,
            turn.responseId ? `response=${turn.responseId}` : null,
            turn.candidateId ? `candidate=${turn.candidateId}` : null,
            turn.timestamp ? `timestamp=${turn.timestamp}` : null,
            turn.userAttachmentOnly ? "attachment_only=true" : null,
            turn.assistantStopped ? "stopped=true" : null,
          ].filter(Boolean);

          lines.push(
            `<!-- gemini-export: ${commentParts.join(" ")} -->`,
            "",
          );
        }

        if (includeOutline) {
          lines.push(`## turn-${index + 1}`, "", "### User", "");
        } else {
          lines.push("## User", "");
        }

        const userBody = normalizeBlock(turn.userMarkdown);
        lines.push(
          userBody ||
            (turn.userAttachmentOnly
              ? formatAttachmentsMarkdown(turn.userAttachments)
              : ""),
          "",
        );

        if (includeOutline) {
          lines.push("### Gemini", "");
        } else {
          lines.push("## Gemini", "");
        }

        const assistantBody = normalizeBlock(turn.assistantMarkdown);
        lines.push(
          assistantBody ||
            (turn.assistantStopped ? "*[You stopped this response]*" : ""),
          "",
        );
      });

      return `${lines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim()}\n`;
    }

    function conversationIdFromPath(pathname) {
      const parts = String(pathname).split("/").filter(Boolean);
      const appIndex =
        parts[0] === "u" && /^\d+$/.test(parts[1] || "") ? 2 : 0;

      if (parts[appIndex] !== "app" || !parts[appIndex + 1]) {
        return null;
      }

      const conversationId = parts[appIndex + 1];
      return conversationId.startsWith("c_")
        ? conversationId
        : `c_${conversationId}`;
    }

    function accountScopedPath(pathname, targetPath) {
      const accountMatch = String(pathname).match(/^\/u\/(\d+)(?:\/|$)/);
      const normalizedTarget = `/${String(targetPath).replace(/^\/+/, "")}`;

      return accountMatch
        ? `/u/${accountMatch[1]}${normalizedTarget}`
        : normalizedTarget;
    }

    function cleanDocumentTitle(documentTitle) {
      const withoutProduct = String(documentTitle || "")
        .replace(/\s*[-–—]\s*Google Gemini\s*$/i, "")
        .trim();

      return withoutProduct || "Gemini conversation";
    }

    function safeFilename(title) {
      const cleaned = String(title || "Gemini conversation")
        .normalize("NFKC")
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
        .replace(/\s+/g, " ")
        .replace(/[.\s-]+$/g, "")
        .trim()
        .slice(0, 120);

      return `${cleaned || "Gemini conversation"}.md`;
    }

    return Object.freeze({
      HISTORY_RPC_ID,
      accountScopedPath,
      cleanDocumentTitle,
      collectHistoryPages,
      conversationIdFromPath,
      extractTurn,
      fnv1a,
      historyToChronologicalTurns,
      parseBatchexecuteResponse,
      parseHistoryPage,
      renderMarkdown,
      safeFilename,
      turnPreview,
      validateConversation,
    });
  },
);

(function runGeminiExporterUserscript() {
  "use strict";

  const Core = globalThis.GeminiWebExporterCore;
  if (!Core) {
    throw new Error("Gemini exporter core failed to initialize.");
  }

  const ROOT_ID = "gemini-web-exporter-root";
  const HISTORY_PAGE_SIZE = 50;
  const PREFERENCE_KEYS = Object.freeze({
    collapsed: "ui.collapsed",
    includeMetadata: "export.includeMetadata",
    includeOutline: "export.includeOutline",
  });
  const pageWindow =
    typeof unsafeWindow !== "undefined" ? unsafeWindow : globalThis;

  function isConversationPage() {
    return Core.conversationIdFromPath(location.pathname) !== null;
  }

  function getGeminiConfig() {
    const config = pageWindow.WIZ_global_data;
    const required = ["cfb2h", "FdrFJe", "SNlM0e"];

    if (
      !config ||
      required.some(
        (key) => typeof config[key] !== "string" || config[key].length === 0,
      )
    ) {
      throw new Error(
        "Gemini's page configuration is not ready. Reload the conversation and try again.",
      );
    }

    return config;
  }

  function makeRequestId() {
    return String(Math.floor(Math.random() * 9_000_000) + 1_000_000);
  }

  function cloneForPageRealm(value) {
    return typeof cloneInto === "function"
      ? cloneInto(value, pageWindow)
      : value;
  }

  function readBooleanPreference(key, fallback) {
    if (typeof GM_getValue !== "function") {
      return fallback;
    }

    try {
      const value = GM_getValue(key, fallback);
      return typeof value === "boolean" ? value : fallback;
    } catch (error) {
      console.warn("[Gemini Exporter] Could not read preference", key, error);
      return fallback;
    }
  }

  function writeBooleanPreference(key, value) {
    if (typeof GM_setValue !== "function") {
      return;
    }

    try {
      GM_setValue(key, Boolean(value));
    } catch (error) {
      console.warn("[Gemini Exporter] Could not save preference", key, error);
    }
  }

  async function fetchHistoryPage(conversationId, cursor) {
    const config = getGeminiConfig();
    const query = new URLSearchParams({
      rpcids: Core.HISTORY_RPC_ID,
      "source-path": location.pathname,
      bl: config.cfb2h,
      "f.sid": config.FdrFJe,
      hl: (document.documentElement.lang || "en").split("-")[0],
      _reqid: makeRequestId(),
      rt: "c",
    });
    const pageId = new URLSearchParams(location.search).get("pageId");
    if (pageId) {
      query.set("pageId", pageId);
    }
    const rpcArguments = [
      conversationId,
      HISTORY_PAGE_SIZE,
      cursor,
      1,
      [0],
      [4],
      null,
      1,
    ];
    const rpcCall = [
      Core.HISTORY_RPC_ID,
      JSON.stringify(rpcArguments),
      null,
      "generic",
    ];
    const body = new URLSearchParams({
      "f.req": JSON.stringify([[rpcCall]]),
      at: config.SNlM0e,
    });
    const endpointPath = Core.accountScopedPath(
      location.pathname,
      "/_/BardChatUi/data/batchexecute",
    );
    const endpoint = new URL(endpointPath, location.origin);
    endpoint.search = query.toString();

    const requestOptions = cloneForPageRealm({
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "X-Same-Domain": "1",
      },
      body: body.toString(),
    });
    const response = await pageWindow.fetch(
      endpoint.toString(),
      requestOptions,
    );
    const text = await response.text();

    if (!response.ok) {
      throw new Error(
        `Gemini history request failed with HTTP ${response.status}.`,
      );
    }

    return text;
  }

  function downloadMarkdown(markdown, filename) {
    const blob = new Blob([markdown], {
      type: "text/markdown;charset=utf-8",
    });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");

    link.href = objectUrl;
    link.download = filename;
    link.style.display = "none";
    document.body.append(link);
    link.click();
    link.remove();

    setTimeout(() => URL.revokeObjectURL(objectUrl), 30_000);
  }

  function createUi() {
    const preferences = {
      collapsed: readBooleanPreference(PREFERENCE_KEYS.collapsed, false),
      includeMetadata: readBooleanPreference(
        PREFERENCE_KEYS.includeMetadata,
        true,
      ),
      includeOutline: readBooleanPreference(
        PREFERENCE_KEYS.includeOutline,
        true,
      ),
    };
    const host = document.createElement("div");
    host.id = ROOT_ID;
    const shadow = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = `
        :host {
          all: initial;
          position: fixed;
          right: 22px;
          bottom: 22px;
          z-index: 2147483647;
          font-family: "Google Sans", system-ui, -apple-system, sans-serif;
        }

        .stack {
          display: flex;
          flex-direction: column;
          align-items: flex-end;
          gap: 10px;
        }

        button,
        input {
          font: inherit;
        }

        button {
          appearance: none;
          border: 0;
          cursor: pointer;
        }

        .control {
          display: flex;
          overflow: hidden;
          border: 1px solid rgba(255, 255, 255, 0.22);
          border-radius: 999px;
          background: #1f1f1f;
          color: #fff;
          box-shadow: 0 4px 18px rgba(0, 0, 0, 0.28);
        }

        .export-button,
        .menu-button {
          display: inline-flex;
          min-height: 42px;
          align-items: center;
          justify-content: center;
          background: transparent;
          color: inherit;
        }

        .export-button {
          gap: 8px;
          min-width: 142px;
          padding: 0 16px;
          font-weight: 650;
          white-space: nowrap;
          transition: min-width 120ms ease, padding 120ms ease;
        }

        .download-icon {
          font-size: 18px;
          line-height: 1;
        }

        .menu-button {
          width: 38px;
          border-left: 1px solid rgba(255, 255, 255, 0.16);
          font-size: 21px;
          line-height: 1;
        }

        .control[data-collapsed="true"] .export-button {
          min-width: 42px;
          padding: 0 12px;
        }

        .control[data-collapsed="true"] .export-label {
          display: none;
        }

        .export-button:hover,
        .menu-button:hover {
          background: #303030;
        }

        button:focus-visible {
          outline: 3px solid #a8c7fa;
          outline-offset: -3px;
        }

        button:disabled {
          cursor: progress;
          opacity: 0.72;
        }

        .panel {
          box-sizing: border-box;
          width: min(270px, calc(100vw - 32px));
          border: 1px solid rgba(255, 255, 255, 0.18);
          border-radius: 14px;
          background: #1f1f1f;
          color: #fff;
          padding: 14px;
          box-shadow: 0 6px 24px rgba(0, 0, 0, 0.34);
        }

        .panel[hidden] {
          display: none;
        }

        .panel-heading {
          margin: 0 0 10px;
          font-size: 13px;
          font-weight: 700;
          letter-spacing: 0.01em;
        }

        .option {
          display: grid;
          grid-template-columns: 20px minmax(0, 1fr);
          gap: 9px;
          align-items: start;
          border-radius: 9px;
          cursor: pointer;
          padding: 8px 6px;
        }

        .option:hover {
          background: rgba(255, 255, 255, 0.07);
        }

        .option input {
          width: 16px;
          height: 16px;
          margin: 1px 0 0;
          accent-color: #a8c7fa;
        }

        .option-copy {
          display: flex;
          min-width: 0;
          flex-direction: column;
          gap: 3px;
        }

        .option-label {
          font-size: 13px;
          font-weight: 650;
          line-height: 1.2;
        }

        .option-description {
          color: #c7c7c7;
          font-size: 11px;
          font-weight: 450;
          line-height: 1.35;
        }

        .compact-toggle {
          width: 100%;
          margin-top: 10px;
          border-top: 1px solid rgba(255, 255, 255, 0.14);
          background: transparent;
          color: #a8c7fa;
          padding: 12px 6px 3px;
          text-align: left;
          font-size: 12px;
          font-weight: 650;
        }

        .compact-toggle:hover {
          color: #d3e3fd;
        }

        .toast {
          box-sizing: border-box;
          display: none;
          max-width: min(420px, calc(100vw - 44px));
          border: 1px solid rgba(255, 255, 255, 0.18);
          border-radius: 12px;
          background: #1f1f1f;
          color: #fff;
          font: 500 13px/1.45 system-ui, -apple-system, sans-serif;
          padding: 11px 13px;
          box-shadow: 0 4px 18px rgba(0, 0, 0, 0.28);
        }

        .toast[data-kind="error"] {
          background: #8c1d18;
        }

        @media (max-width: 520px) {
          :host {
            right: 12px;
            bottom: 12px;
          }
        }
    `;

    const stack = document.createElement("div");
    stack.className = "stack";

    const toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");

    const panel = document.createElement("div");
    panel.className = "panel";
    panel.hidden = true;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-label", "Export options");

    const panelHeading = document.createElement("p");
    panelHeading.className = "panel-heading";
    panelHeading.textContent = "Export options";

    function createOption({
      label,
      description,
      checked,
      onChange,
    }) {
      const option = document.createElement("label");
      option.className = "option";

      const input = document.createElement("input");
      input.type = "checkbox";
      input.checked = checked;
      input.addEventListener("change", () => onChange(input.checked));

      const copy = document.createElement("span");
      copy.className = "option-copy";

      const optionLabel = document.createElement("span");
      optionLabel.className = "option-label";
      optionLabel.textContent = label;

      const optionDescription = document.createElement("span");
      optionDescription.className = "option-description";
      optionDescription.textContent = description;

      copy.append(optionLabel, optionDescription);
      option.append(input, copy);
      return { option, input };
    }

    const outlineOption = createOption({
      label: "Conversation outline",
      description: "Linked turn list with short prompt previews",
      checked: preferences.includeOutline,
      onChange(value) {
        preferences.includeOutline = value;
        writeBooleanPreference(PREFERENCE_KEYS.includeOutline, value);
      },
    });
    const metadataOption = createOption({
      label: "Export metadata",
      description: "Source, export details, validation and turn IDs",
      checked: preferences.includeMetadata,
      onChange(value) {
        preferences.includeMetadata = value;
        writeBooleanPreference(PREFERENCE_KEYS.includeMetadata, value);
      },
    });

    const compactToggle = document.createElement("button");
    compactToggle.type = "button";
    compactToggle.className = "compact-toggle";

    panel.append(
      panelHeading,
      outlineOption.option,
      metadataOption.option,
      compactToggle,
    );

    const control = document.createElement("div");
    control.className = "control";

    const exportButton = document.createElement("button");
    exportButton.type = "button";
    exportButton.className = "export-button";
    exportButton.setAttribute("aria-label", "Export Markdown");

    const downloadIcon = document.createElement("span");
    downloadIcon.className = "download-icon";
    downloadIcon.setAttribute("aria-hidden", "true");
    downloadIcon.textContent = "↓";

    const exportLabel = document.createElement("span");
    exportLabel.className = "export-label";
    exportLabel.textContent = "Export Markdown";

    exportButton.append(downloadIcon, exportLabel);

    const menuButton = document.createElement("button");
    menuButton.type = "button";
    menuButton.className = "menu-button";
    menuButton.textContent = "⋮";
    menuButton.setAttribute("aria-label", "Export options");
    menuButton.setAttribute("aria-haspopup", "dialog");
    menuButton.setAttribute("aria-expanded", "false");

    control.append(exportButton, menuButton);
    stack.append(toast, panel, control);
    shadow.append(style, stack);
    let toastTimer = null;

    function showToast(message, kind = "success", duration = 8_000) {
      clearTimeout(toastTimer);
      toast.textContent = message;
      toast.dataset.kind = kind;
      toast.style.display = "block";
      toastTimer = setTimeout(() => {
        toast.style.display = "none";
      }, duration);
    }

    function setPanelOpen(open) {
      panel.hidden = !open;
      menuButton.setAttribute("aria-expanded", String(open));
    }

    function setCollapsed(collapsed, persist = true) {
      preferences.collapsed = collapsed;
      control.dataset.collapsed = String(collapsed);
      exportButton.title = collapsed ? "Export Markdown" : "";
      compactToggle.textContent = collapsed
        ? "Use expanded control"
        : "Use compact control";

      if (persist) {
        writeBooleanPreference(PREFERENCE_KEYS.collapsed, collapsed);
      }
    }

    async function exportCurrentConversation() {
      const conversationId = Core.conversationIdFromPath(location.pathname);
      if (!conversationId) {
        showToast("Open a Gemini conversation before exporting.", "error");
        return;
      }

      setPanelOpen(false);
      exportButton.disabled = true;
      exportButton.setAttribute("aria-label", "Exporting");
      downloadIcon.textContent = "…";
      exportLabel.textContent = "Exporting…";

      try {
        const history = await Core.collectHistoryPages((cursor) =>
          fetchHistoryPage(conversationId, cursor),
        );
        const turns = Core.historyToChronologicalTurns(
          history.rawTurnsNewestFirst,
        );
        const diagnostics = Core.validateConversation(turns);
        const title = Core.cleanDocumentTitle(document.title);
        const exportedAt = new Date().toISOString();
        const markdown = Core.renderMarkdown({
          title,
          sourceUrl: location.href,
          conversationId,
          exportedAt,
          turns,
          diagnostics,
          includeMetadata: preferences.includeMetadata,
          includeOutline: preferences.includeOutline,
        });
        const filename = Core.safeFilename(title);

        downloadMarkdown(markdown, filename);
        console.info("[Gemini Exporter] Export complete", {
          filename,
          pages: history.pages.length,
          ...diagnostics,
        });
        const details = [];
        if (diagnostics.stoppedTurns?.length > 0) {
          details.push(`${diagnostics.stoppedTurns.length} stopped`);
        }
        if (diagnostics.attachmentOnlyUserTurns?.length > 0) {
          details.push(
            `${diagnostics.attachmentOnlyUserTurns.length} attachment-only`,
          );
        }
        const detailsSuffix =
          details.length > 0 ? ` (${details.join(", ")})` : "";
        showToast(
          `Exported ${turns.length} turns${detailsSuffix} from ${history.pages.length} page${
            history.pages.length === 1 ? "" : "s"
          }. Validation: ${diagnostics.fingerprint}.`,
        );
      } catch (error) {
        console.error("[Gemini Exporter] Export failed", error);
        showToast(
          `Export stopped: ${error instanceof Error ? error.message : String(error)}`,
          "error",
          15_000,
        );
      } finally {
        exportButton.disabled = false;
        exportButton.setAttribute("aria-label", "Export Markdown");
        downloadIcon.textContent = "↓";
        exportLabel.textContent = "Export Markdown";
      }
    }

    exportButton.addEventListener("click", exportCurrentConversation);
    menuButton.addEventListener("click", () => {
      setPanelOpen(panel.hidden);
    });
    compactToggle.addEventListener("click", () => {
      setCollapsed(!preferences.collapsed);
      setPanelOpen(false);
    });
    document.addEventListener(
      "pointerdown",
      (event) => {
        if (!event.composedPath().includes(host)) {
          setPanelOpen(false);
        }
      },
      true,
    );
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        setPanelOpen(false);
      }
    });

    setCollapsed(preferences.collapsed, false);
    return { host, exportButton };
  }

  const ui = createUi();
  document.documentElement.append(ui.host);

  function syncRoute() {
    ui.host.style.display = isConversationPage() ? "block" : "none";
  }

  syncRoute();
  setInterval(syncRoute, 1_000);
})();
