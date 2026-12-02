/* ACP reply preview. The source and libraries are local to the desktop. */
(async function () {
  "use strict";
  const content = document.getElementById("content");
  const message = document.getElementById("message");
  let markdown = "";
  try {
    const encoded = JSON.parse(document.getElementById("source").textContent);
    const bytes = Uint8Array.from(atob(encoded), character => character.charCodeAt(0));
    markdown = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!globalThis.marked || !globalThis.DOMPurify) throw new Error("Markdown renderer unavailable");
    content.innerHTML = DOMPurify.sanitize(marked.parse(markdown, { gfm: true }));
    content.querySelectorAll("a[href]").forEach(link => {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
    });
  } catch (error) {
    message.textContent = "The formatted preview could not be loaded. The original Markdown is shown below.";
    const pre = document.createElement("pre");
    pre.textContent = markdown;
    content.replaceChildren(pre);
    return;
  }

  const diagrams = Array.from(content.querySelectorAll("pre > code.language-mermaid"));
  if (!diagrams.length) return;
  if (!globalThis.mermaid) {
    await new Promise(resolve => {
      const script = document.createElement("script");
      script.src = document.body.dataset.mermaid;
      script.onload = script.onerror = resolve;
      document.head.appendChild(script);
    });
  }
  if (!globalThis.mermaid) {
    message.textContent = "Diagrams could not be rendered; their source is shown below.";
    return;
  }
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false,
    theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "default",
    flowchart: { htmlLabels: false } });
  for (let index = 0; index < diagrams.length; index++) {
    const code = diagrams[index];
    try {
      const result = await mermaid.render("acp-diagram-" + index, code.textContent);
      const figure = document.createElement("figure");
      figure.className = "diagram";
      figure.innerHTML = DOMPurify.sanitize(result.svg, { USE_PROFILES: { svg: true, svgFilters: true } });
      if (!figure.querySelector("svg")) throw new Error("Diagram unavailable");
      code.parentElement.replaceWith(figure);
    } catch (error) {
      message.textContent = "Some diagrams could not be rendered; their source is shown below.";
    }
  }
})();
