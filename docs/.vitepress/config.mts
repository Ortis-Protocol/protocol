import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defineConfig } from "vitepress";

const PAGES = [
  { text: "Overview", file: "index.md", about: "Start page and a first request" },
  { text: "What is the Ortis Protocol?", file: "what-is-ortis.md", about: "The idea and the parts, in plain words" },
  { text: "What is an OSP?", file: "what-is-an-osp.md", about: "The specs, one sentence each, with their status" },
  { text: "Glossary", file: "glossary.md", about: "Short definitions" },
  { text: "Privacy", file: "privacy/index.md", about: "What is public, what is sealed and what stays off the record" },
  { text: "How privacy is achieved", file: "privacy/how-it-works.md", about: "Each mechanism in plain words, with the spec behind it" },
  { text: "Sealed events and groups", file: "privacy/sealed-events.md", about: "Send something only named readers can open; check an event before publishing" },
  { text: "What is not private", file: "privacy/limits.md", about: "Who can see what, and what the protocol does not protect" },
  { text: "Build an app", file: "build-an-app.md", about: "Read, ask a member for a key, post in their name" },
  { text: "Read over HTTP", file: "read-over-http.md", about: "Every parameter and event kind, with curl" },
  { text: "For AI agents", file: "ai-agents.md", about: "Rules, fixed facts and common mistakes. Agents read this first" },
  { text: "nostr", file: "reference/nostr.md", about: "Library: keys, events, app keys, relay" },
  { text: "record-client", file: "reference/record-client.md", about: "Library: read the public record" },
];
const link = (file: string) => `/${file.replace(/(index)?\.md$/, "")}`;
const items = (from: number, to: number) => PAGES.slice(from, to).map((p) => ({ text: p.text, link: link(p.file) }));

/** The Markdown of a page as an agent should get it: with the included readme in place. */
function markdown(srcDir: string, file: string): string {
  const path = join(srcDir, file);
  return readFileSync(path, "utf8").replace(/<!--@include: (.+?)-->/g, (_, target: string) =>
    readFileSync(join(dirname(path), target.trim()), "utf8").trim(),
  );
}

export default defineConfig({
  title: "Ortis Protocol",
  description: "An open protocol for the online space of a local community",
  lang: "en",
  cleanUrls: true,
  themeConfig: {
    search: { provider: "local" },
    sidebar: [
      { text: "Start here", items: items(0, 4) },
      { text: "Privacy", items: items(4, 8) },
      { text: "Build", items: items(8, 11) },
      { text: "Libraries", items: items(11, 13) },
    ],
    socialLinks: [{ icon: "github", link: "https://github.com/Ortis-Protocol" }],
    editLink: { pattern: "https://github.com/Ortis-Protocol/protocol/edit/main/docs/:path" },
  },
  // For AI agents: /llms.txt is the index, /llms-full.txt everything in one file, and every page is also served as .md.
  buildEnd({ srcDir, outDir }) {
    const write = (name: string, text: string) => {
      mkdirSync(dirname(join(outDir, name)), { recursive: true });
      writeFileSync(join(outDir, name), text);
    };
    for (const p of PAGES) write(p.file, markdown(srcDir, p.file));
    write(
      "llms.txt",
      `# Ortis Protocol\n\n> An open protocol for the online space of a local community. Read ai-agents.md first.\n\n## Docs\n\n${PAGES.map((p) => `- [${p.text}](/${p.file}): ${p.about}`).join("\n")}\n\nEverything in one file: [/llms-full.txt](/llms-full.txt)\n`,
    );
    write("llms-full.txt", PAGES.map((p) => markdown(srcDir, p.file).trim()).join("\n\n---\n\n") + "\n");
  },
});
