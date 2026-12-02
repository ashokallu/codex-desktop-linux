"use strict";

// The renderer-side Markdown helper the ACP surfaces render their replies
// with. The factory is injected into the bundle as it is, so it carries no
// imports and stays self-contained.

function acpMarkdownFactory() {
  "use strict";
  var MAX_CHARS = 200000;
  var MAX_DEPTH = 4;
  var MAX_NODES = 4000;
  var MAX_INLINE_CHARS = 8192;
  var nodes = 0;
  function reserveNode() {
    if (++nodes > MAX_NODES) throw Error("ACP_MARKDOWN_NODE_LIMIT");
  }
  function el(tag) { reserveNode(); return document.createElement(tag); }
  function addText(parent, value) {
    if (value) { reserveNode(); parent.appendChild(document.createTextNode(value)); }
  }
  function safeHref(raw) {
    if (typeof raw !== "string") return null;
    var href = raw.trim();
    if (!href || href.length > 2048 || /[\s\u0000-\u001f]/.test(href)) return null;
    var scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(href);
    if (!scheme) return null;
    var name = scheme[1].toLowerCase();
    return name === "http" || name === "https" || name === "mailto" ? href : null;
  }
  var INLINE_PATTERN = /(`[^`\n]+`)|(\*\*[^*\n]+(?:\*[^*\n]+)*\*\*)|(__[^_\n]+(?:_[^_\n]+)*__)|(\*[^*\n]+\*)|(~~[^~\n]+~~)|(\[[^\[\]\n]+\]\([^)\s]+(?:\s+"[^"]*")?\))|(https?:\/\/[^\s<>\]]+)/g;
  function appendInline(parent, text, depth) {
    if (!text) return;
    if (depth >= MAX_DEPTH || text.length > MAX_INLINE_CHARS) { addText(parent, text); return; }
    var pattern = new RegExp(INLINE_PATTERN.source, "g");
    var last = 0;
    var match;
    while ((match = pattern.exec(text)) !== null) {
      addText(parent, text.slice(last, match.index));
      var token = match[0];
      if (match[1]) {
        var code = el("code");
        code.style.cssText = "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em;" +
          "background:color-mix(in srgb,CanvasText 8%,transparent);padding:0 .3em;border-radius:4px";
        code.textContent = token.slice(1, -1);
        parent.appendChild(code);
      } else if (match[2] || match[3]) {
        var strong = el("strong");
        appendInline(strong, token.slice(2, -2), depth + 1);
        parent.appendChild(strong);
      } else if (match[4]) {
        var emphasis = el("em");
        appendInline(emphasis, token.slice(1, -1), depth + 1);
        parent.appendChild(emphasis);
      } else if (match[5]) {
        var strike = el("del");
        appendInline(strike, token.slice(2, -2), depth + 1);
        parent.appendChild(strike);
      } else if (match[6]) {
        var linkParts = /^\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$/.exec(token);
        var href = linkParts ? safeHref(linkParts[2]) : null;
        if (href) {
          var anchor = el("a");
          anchor.setAttribute("href", href);
          anchor.setAttribute("rel", "noopener noreferrer");
          appendInline(anchor, linkParts[1], depth + 1);
          parent.appendChild(anchor);
        } else addText(parent, token);
      } else if (match[7]) {
        var url = token.replace(/[.,;:!?]+$/, "");
        var trailing = token.slice(url.length);
        if (!safeHref(url)) { addText(parent, token); last = match.index + token.length; continue; }
        var bare = el("a");
        bare.setAttribute("href", url);
        bare.setAttribute("rel", "noopener noreferrer");
        bare.textContent = url;
        parent.appendChild(bare);
        addText(parent, trailing);
      } else addText(parent, token);
      last = match.index + token.length;
    }
    addText(parent, text.slice(last));
  }
  function splitTableRow(line) {
    var trimmed = line.trim();
    if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
    if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
    return trimmed.split("|").map(function (cell) { return cell.trim(); });
  }
  function isTableSeparator(line) {
    if (typeof line !== "string" || !line.includes("-")) return false;
    var cells = splitTableRow(line);
    return cells.length > 0 && cells.every(function (cell) { return /^:?-{3,}:?$/.test(cell); });
  }
  function startsBlock(line) {
    return /^```|^~~~|^#{1,6}\s|^>\s?|^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line) ||
      /^(\s*)([-*+]|\d+[.)])\s+/.test(line);
  }
  function renderBlocks(parent, lines, depth) {
    var i = 0;
    while (i < lines.length) {
      var line = lines[i];
      if (/^\s*$/.test(line)) { i++; continue; }
      var fence = /^```(.*)$|^~~~(.*)$/.exec(line);
      if (fence) {
        var marker = line.startsWith("~~~") ? "~~~" : "```";
        var codeLines = [];
        i++;
        while (i < lines.length && !lines[i].startsWith(marker)) codeLines.push(lines[i++]);
        if (i < lines.length) i++;
        var pre = el("pre");
        pre.style.cssText = "white-space:pre;overflow:auto;max-height:24rem;margin:.5em 0;padding:.6em .8em;" +
          "border-radius:6px;background:color-mix(in srgb,CanvasText 7%,transparent);line-height:1.45";
        var fenced = el("code");
        fenced.style.cssText = "font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em";
        fenced.textContent = codeLines.join("\n");
        pre.appendChild(fenced);
        parent.appendChild(pre);
        continue;
      }
      var heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
      if (heading) {
        var level = heading[1].length;
        var head = el(level === 1 ? "h4" : level === 2 ? "h5" : "h6");
        head.style.cssText = level === 1 ? "margin:.7em 0 .35em;font-size:1.08rem;line-height:1.35" :
          level === 2 ? "margin:.65em 0 .3em;font-size:1rem;line-height:1.35" :
          "margin:.6em 0 .3em;font-size:.94rem;line-height:1.35";
        appendInline(head, heading[2], depth);
        parent.appendChild(head);
        i++;
        continue;
      }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
        var rule = el("hr");
        rule.style.cssText = "border:none;border-top:1px solid color-mix(in srgb,CanvasText 25%,transparent);margin:.8em 0";
        parent.appendChild(rule);
        i++;
        continue;
      }
      if (/^>\s?/.test(line) && depth < MAX_DEPTH) {
        var quoteLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i])) quoteLines.push(lines[i++].replace(/^>\s?/, ""));
        var quote = el("blockquote");
        quote.style.cssText = "margin:.5em 0;padding:.1em 0 .1em .8em;" +
          "border-left:3px solid color-mix(in srgb,CanvasText 30%,transparent)";
        renderBlocks(quote, quoteLines, depth + 1);
        parent.appendChild(quote);
        continue;
      }
      if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        var header = splitTableRow(line);
        i += 2;
        var rows = [];
        while (i < lines.length && lines[i].includes("|") && !/^\s*$/.test(lines[i]))
          rows.push(splitTableRow(lines[i++]));
        var table = el("table");
        table.style.cssText = "border-collapse:collapse;margin:.5em 0;max-width:100%";
        var headRow = el("tr");
        header.forEach(function (cell) {
          var th = el("th");
          th.style.cssText = "border:1px solid color-mix(in srgb,CanvasText 25%,transparent);padding:.3em .6em;text-align:left";
          appendInline(th, cell, depth);
          headRow.appendChild(th);
        });
        var thead = el("thead");
        thead.appendChild(headRow);
        table.appendChild(thead);
        var tbody = el("tbody");
        rows.forEach(function (row) {
          var tr = el("tr");
          header.forEach(function (_cell, index) {
            var td = el("td");
            td.style.cssText = "border:1px solid color-mix(in srgb,CanvasText 25%,transparent);padding:.3em .6em;text-align:left";
            appendInline(td, row[index] || "", depth);
            tr.appendChild(td);
          });
          tbody.appendChild(tr);
        });
        table.appendChild(tbody);
        var scroller = el("div");
        scroller.style.cssText = "overflow-x:auto";
        scroller.appendChild(table);
        parent.appendChild(scroller);
        continue;
      }
      var item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (item) {
        var baseIndent = item[1].length;
        var ordered = /\d/.test(item[2]);
        var list = el(ordered ? "ol" : "ul");
        list.style.cssText = "margin:.35em 0;padding-left:1.4em";
        var lastItem = null;
        var nested = null;
        while (i < lines.length) {
          var entry = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (!entry) break;
          if (entry[1].length > baseIndent && lastItem) {
            if (!nested) {
              nested = el(/\d/.test(entry[2]) ? "ol" : "ul");
              nested.style.cssText = "margin:.2em 0;padding-left:1.3em";
              lastItem.appendChild(nested);
            }
            var childItem = el("li");
            appendInline(childItem, entry[3], depth);
            nested.appendChild(childItem);
          } else {
            nested = null;
            lastItem = el("li");
            appendInline(lastItem, entry[3], depth);
            list.appendChild(lastItem);
          }
          i++;
        }
        parent.appendChild(list);
        continue;
      }
      var paragraph = el("p");
      paragraph.style.cssText = "margin:.35em 0;line-height:1.55";
      var first = true;
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !( !first && startsBlock(lines[i])) &&
          !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))) {
        if (!first) paragraph.appendChild(el("br"));
        appendInline(paragraph, lines[i].trim(), depth);
        first = false;
        i++;
      }
      parent.appendChild(paragraph);
    }
  }
  function render(container, text) {
    try {
      if (!container) return false;
      var value = typeof text === "string" ? text : "";
      container.replaceChildren();
      nodes = 0;
      container.style.whiteSpace = "";
      if (value.length > MAX_CHARS) { container.textContent = value; container.style.whiteSpace = "pre-wrap"; return false; }
      renderBlocks(container, value.replace(/\r\n?/g, "\n").split("\n"), 0);
      return true;
    } catch (error) {
      try {
        container.textContent = typeof text === "string" ? text : "";
        container.style.whiteSpace = "pre-wrap";
      } catch (ignored) { }
      return false;
    }
  }
  return { render: render };
}

// Renderer factory. Serialized via toString() into the patched bundle, so it
// must stay fully self-contained: no patch-scope references, no require(),
// no block comments, no provider/credential/shell access. Panel DOM is plain
// document API (no React import needed); only the small task entry point is
// a function component rendered through the bundle's own jsx runtime, which
// is passed in as a prop captured from the patched call site.

module.exports = {
  acpMarkdownFactory,
};
