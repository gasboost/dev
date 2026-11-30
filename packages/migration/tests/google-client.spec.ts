import { sheets } from "@googleapis/sheets";
import { once } from "node:events";
import { createServer } from "node:http";
import { text } from "node:stream/consumers";
import { expect, it } from "vitest";
import { apply, type Migration } from "../src/index.js";

it("uses one SDK write without transport retries and hides API error bodies", async () => {
  const writes: unknown[] = [];
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "POST" && request.url?.endsWith(":batchUpdate")) {
      writes.push(JSON.parse(await text(request)));
      response.writeHead(503);
      response.end(
        JSON.stringify({ error: { message: "sensitive server details" } }),
      );
      return;
    }
    response.end(JSON.stringify({ sheets: [] }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No mock Sheets server port.");
    const client = sheets({
      version: "v4",
      rootUrl: `http://127.0.0.1:${address.port}/`,
      retry: true,
      retryConfig: { retry: 2, httpMethodsToRetry: ["POST"] },
    });
    const table = { name: "people", columns: ["id"] };
    const migration = {
      version: 1,
      id: "0001",
      operations: [{ type: "createTable", table }],
      schema: [table],
    } satisfies Migration;
    await expect(
      apply({ spreadsheetId: "test-id", migrations: [migration], client }),
    ).rejects.toThrow(/^Migration 0001 has an unknown outcome\./);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      requests: expect.arrayContaining([
        {
          addSheet: {
            properties: expect.objectContaining({ title: "people" }),
          },
        },
        {
          addSheet: {
            properties: expect.objectContaining({
              title: "__gasboost_migrations",
            }),
          },
        },
      ]),
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
