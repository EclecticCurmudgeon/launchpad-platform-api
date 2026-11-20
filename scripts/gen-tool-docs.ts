// npm run docs:tools — rewrites docs/mcp-api/tools.md from the registered tools.
import { writeFileSync } from "node:fs";
import { renderToolDocs } from "../src/mcp/toolDocs.js";
import { testConfig } from "../src/testing/config.js";

const out = new URL("../docs/mcp-api/tools.md", import.meta.url);
writeFileSync(out, await renderToolDocs(testConfig()));
console.log(`wrote ${out.pathname}`);
