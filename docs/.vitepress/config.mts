import { defineConfig } from "vitepress";

const repo = "https://github.com/tmac1973/app-toolchest";

// Published to GitHub Pages by .github/workflows/docs.yml.
export default defineConfig({
  title: "App Toolchest",
  description: "Self-hosted web app containers that your AI coding agent builds, previews and ships through MCP.",
  base: "/app-toolchest/",
  lang: "en-US",
  cleanUrls: true,
  lastUpdated: true,
  // Links to http://localhost:8080 point at the reader's own install. Every other dead link fails the build.
  ignoreDeadLinks: "localhostLinks",
  head: [
    ["link", { rel: "icon", type: "image/svg+xml", href: "/app-toolchest/favicon.svg" }],
    ["meta", { name: "theme-color", content: "#2357d9" }],
  ],
  themeConfig: {
    nav: [
      { text: "Guide", link: "/getting-started" },
      { text: "MCP tools", link: "/reference/mcp-tools" },
      { text: "GitHub", link: repo },
    ],
    sidebar: [
      {
        text: "Introduction",
        items: [
          { text: "What is App Toolchest?", link: "/" },
          { text: "Getting started", link: "/getting-started" },
        ],
      },
      {
        text: "Guide",
        items: [
          { text: "Installing", link: "/install" },
          { text: "Running it for your network", link: "/network" },
          { text: "Upgrading", link: "/upgrading" },
          { text: "Configuration", link: "/configuration" },
          { text: "Connecting a coding harness", link: "/connect-harness" },
          { text: "Bringing an existing project", link: "/import-a-project" },
          { text: "Exporting an app", link: "/export" },
          { text: "Trust model", link: "/trust-model" },
        ],
      },
      {
        text: "Templates",
        items: [
          { text: "web-pocketbase", link: "/templates/web-pocketbase" },
          { text: "static", link: "/templates/static" },
          { text: "node-sqlite", link: "/templates/node-sqlite" },
          { text: "Writing a template", link: "/templates/authoring" },
        ],
      },
      {
        text: "Reference",
        items: [
          { text: "MCP tools", link: "/reference/mcp-tools" },
          { text: "Architecture", link: "/architecture" },
        ],
      },
      {
        text: "Project",
        items: [{ text: "Development", link: "/development" }],
      },
    ],
    socialLinks: [{ icon: "github", link: repo }],
    editLink: { pattern: `${repo}/edit/main/docs/:path`, text: "Edit this page on GitHub" },
    search: { provider: "local" },
    outline: { level: [2, 3] },
    footer: { message: "Released under the GNU AGPL v3.0." },
  },
});
