// ---------------------------------------------------------------------------
// n8n Phase B.4-1.2 — who can reach the REMOTE n8n MCP connection.
//
// Today: the read-only discovery routes and shutdown. No tool, agent or service
// holds it and nothing invokes a remote tool, so a remote server's words never
// enter a model's context. This makes that a test, so a change that wires it
// further has to do so on purpose. A text scan of production source.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { productionSourceFiles, readRepoFile, stripComments } from "./helpers/source-scan.js";

const holding = (pattern: RegExp, except: RegExp = /$^/) =>
  productionSourceFiles()
    .filter((file) => !except.test(file))
    .filter((file) => pattern.test(stripComments(readRepoFile(file))))
    .sort();

describe("the remote n8n MCP connection", () => {
  it("is built in the container alone", () => {
    expect(holding(/new HttpMcpConnection\b/)).toEqual(["apps/api/src/services/container.ts"]);
  });

  it("is held by the discovery route and shutdown only", () => {
    expect(holding(/\bgetN8nMcpConnector\b/)).toEqual([
      "apps/api/src/index.ts",
      "apps/api/src/routes/n8n-mcp.ts",
      "apps/api/src/services/container.ts",
    ]);
  });

  it("is never asked to invoke a tool", () => {
    // The connector defines it; no production caller exists.
    expect(holding(/\.invokeTool\s*\(/, /^packages\/n8n\/src\/mcp-connector\.ts$/)).toEqual([]);
  });
});
