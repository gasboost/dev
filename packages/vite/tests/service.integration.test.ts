import { createHash, createHmac } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  build,
  createServer,
  isRunnableDevEnvironment,
  type Plugin,
} from "vite";
import { afterEach, expect, expectTypeOf, test, vi } from "vitest";
import { gasboost, type ServiceCredentials } from "../src";
import { deriveCredentials } from "../src/service";

const secret = "0123456789abcdef".repeat(3);
const sender = { id: "workflow", dependencies: ["expense"] };
const receiver = { id: "expense", trustedClients: ["workflow"] };
const token = createHmac("sha256", secret)
  .update('["gasboost:service:v1","workflow","expense"]')
  .digest("base64url");
const hash = createHash("sha256").update(token).digest("hex");
const roots: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(service: object = sender, source = "") {
  vi.stubEnv("GASBOOST_MASTER_SECRET", undefined);
  const root = mkdtempSync(join(process.cwd(), ".service-"));
  roots.push(root);
  const entry = join(root, "main.ts");
  writeFileSync(
    join(root, "gasboost.config.ts"),
    `export default { service: ${JSON.stringify(service)} }`,
  );
  writeFileSync(join(root, ".env.local"), `GASBOOST_MASTER_SECRET=${secret}`);
  writeFileSync(
    entry,
    source ||
      `
    import { AppsScript } from "@gasboost/app";
    const credentials = GASBOOST_SERVICE;
    export default new AppsScript().call(credentials.id, () => credentials);
  `,
  );
  const plugins = gasboost({ entry });
  const config = { root, configFile: false, logLevel: "silent" } as const;
  return {
    root,
    entry,
    server: () =>
      createServer({
        ...config,
        plugins: [plugins.dev],
        server: { middlewareMode: true },
      }),
    backend: (sourcemap = false) =>
      build({ ...config, plugins: [plugins.build], build: { sourcemap } }),
    frontend: (extra?: Plugin) =>
      build({
        ...config,
        plugins: [plugins.frontend, extra],
        build: { rollupOptions: { input: entry } },
      }),
  };
}

test("directional tokens match auth's SHA-256 hex verifier", () => {
  vi.stubEnv("GITHUB_ACTIONS", "false");
  const credentials = deriveCredentials(sender, secret);
  expectTypeOf(credentials).toEqualTypeOf<ServiceCredentials>();
  expect(credentials.tokens.expense).toBe(token);
  expect(deriveCredentials(receiver, secret).trustedClients).toEqual([
    { id: "workflow", tokenHash: hash },
  ]);
  const values = [
    token,
    deriveCredentials(sender, secret + "x").tokens.expense,
    deriveCredentials({ ...sender, id: "other" }, secret).tokens.expense,
    deriveCredentials({ ...sender, dependencies: ["other"] }, secret).tokens
      .other,
    deriveCredentials({ id: "expense", dependencies: ["workflow"] }, secret)
      .tokens.workflow,
  ];
  expect(new Set(values).size).toBe(values.length);
});

test("built GAS files expose only the appropriate direction", async () => {
  for (const [service, included, excluded] of [
    [sender, token, hash],
    [receiver, hash, token],
  ] as const) {
    const app = fixture(service);
    await app.backend();
    expect(readdirSync(join(app.root, "dist"))).toEqual(["main.js"]);
    const code = readFileSync(join(app.root, "dist/main.js"), "utf8");
    expect(code).toContain(`function ${service.id}()`);
    expect(code).toContain(included);
    for (const value of [
      excluded,
      secret,
      "GASBOOST_SERVICE",
      "sourceMappingURL",
    ])
      expect(code).not.toContain(value);
  }
});

test("local SSR gets the same credentials and browser requests are blocked", async () => {
  const app = fixture(sender, "export default GASBOOST_SERVICE.tokens.expense");
  const server = await app.server();
  try {
    const ssr = server.environments.ssr;
    if (!isRunnableDevEnvironment(ssr)) throw new Error("missing SSR");
    expect((await ssr.runner.import(app.entry)).default).toBe(token);
    await expect(server.transformRequest("/main.ts")).rejects.toThrow(
      /credentials/,
    );
  } finally {
    await server.close();
  }
});

test("missing key, public aliases and sourcemaps fail closed", async () => {
  const app = fixture();
  await expect(app.backend(true)).rejects.toThrow(/sourcemap/);
  rmSync(join(app.root, ".env.local"));
  await expect(app.backend()).rejects.toThrow(/GASBOOST_MASTER_SECRET/);
  vi.stubEnv("GASBOOST_MASTER_SECRET", secret);
  vi.stubEnv("VITE_LEAK", secret);
  await expect(app.backend()).rejects.toThrow(/credentials/);
});

test("frontend rejects direct and transitive references before tree shaking", async () => {
  const app = fixture(sender, "console.log(GASBOOST_SERVICE.id)");
  await expect(app.frontend()).rejects.toThrow(/credentials/);
  writeFileSync(app.entry, 'import "./shared";');
  writeFileSync(
    join(app.root, "shared.ts"),
    "export const unused = GASBOOST_SERVICE.tokens;",
  );
  await expect(app.frontend()).rejects.toThrow(/credentials/);
});

test("rejects emitted assets without printing their contents", async () => {
  const app = fixture(sender, "console.log('ok')");
  await app.frontend();
  for (const value of [secret, token]) {
    const result = app.frontend({
      name: "leak",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "leak.txt", source: value });
      },
    });
    await expect(result).rejects.toThrow(/credentials/);
    await expect(result).rejects.not.toThrow(value);
  }
});

test("Actions masks derived tokens and never emits the master key", () => {
  vi.stubEnv("GITHUB_ACTIONS", "true");
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  deriveCredentials(sender, secret);
  expect(write.mock.calls).toEqual([[`::add-mask::${token}\n`]]);
});

test("existing projects without service config need no key", async () => {
  const app = fixture(
    sender,
    `
    import { AppsScript } from "@gasboost/app";
    export default new AppsScript().call("hello", () => "world");
  `,
  );
  writeFileSync(
    join(app.root, "gasboost.config.ts"),
    'export default { appsScript: { type: "webapp" } }',
  );
  rmSync(join(app.root, ".env.local"));
  await app.backend();
  expect(readFileSync(join(app.root, "dist/main.js"), "utf8")).toContain(
    "function hello()",
  );
});

test("process key takes precedence and evaluation failures do not disclose the token", async () => {
  const app = fixture(
    sender,
    "throw new Error(GASBOOST_SERVICE.tokens.expense)",
  );
  vi.stubEnv("GITHUB_ACTIONS", "false");
  vi.stubEnv("GASBOOST_MASTER_SECRET", secret);
  writeFileSync(join(app.root, ".env.local"), "GASBOOST_MASTER_SECRET=short");
  const logs = [
    vi.spyOn(console, "error"),
    vi.spyOn(console, "warn"),
    vi.spyOn(console, "log"),
  ];
  const result = app.backend();
  await expect(result).rejects.toThrow(/evaluate/);
  await expect(result).rejects.not.toThrow(token);
  const output = JSON.stringify(logs.map((log) => log.mock.calls));
  expect(output).not.toContain(token);
  expect(output).not.toContain(secret);
});

test("frontend without a config still rejects reserved references and assets", async () => {
  const web = fixture(sender, "console.log('safe')");
  rmSync(join(web.root, "gasboost.config.ts"));
  rmSync(join(web.root, ".env.local"));
  await web.frontend();
  await expect(
    web.frontend({
      name: "reserved-asset",
      generateBundle() {
        this.emitFile({
          type: "asset",
          fileName: "bad.txt",
          source: "GASBOOST_SERVICE",
        });
      },
    }),
  ).rejects.toThrow(/credentials/);
  for (const expression of [
    "GASBOOST_SERVICE.id",
    "process.env.GASBOOST_MASTER_SECRET",
  ]) {
    writeFileSync(web.entry, `console.log(${expression})`);
    await expect(web.frontend()).rejects.toThrow(/credentials/);
  }
});

test("frontend uses the specified service root for credentials and its own public env", async () => {
  const gas = fixture();
  const web = fixture(sender, "console.log('safe')");
  rmSync(join(web.root, "gasboost.config.ts"));
  rmSync(join(web.root, ".env.local"));
  const run = (frontendServiceRoot: string, extra?: Plugin) =>
    build({
      root: web.root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        gasboost({ entry: gas.entry, frontendServiceRoot }).frontend,
        extra,
      ],
      build: { rollupOptions: { input: web.entry } },
    });
  await expect(run(".")).rejects.toThrow(/not found/);
  await run(gas.root);
  await expect(
    run(gas.root, {
      name: "leak",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "bad.txt", source: token });
      },
    }),
  ).rejects.toThrow(/credentials/);
  vi.stubEnv("VITE_LEAK", secret);
  await expect(run(gas.root)).rejects.toThrow(/credentials/);
  vi.stubEnv("VITE_LEAK", undefined);
  rmSync(join(gas.root, ".env.local"));
  await expect(run(gas.root)).rejects.toThrow(/GASBOOST_MASTER_SECRET/);
  writeFileSync(join(web.root, "gasboost.config.ts"), "export default {}");
  await expect(run(".")).rejects.toThrow(/requires a service/);
});
