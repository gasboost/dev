import { expect, it } from "vitest";
import {
  normalizeGasboostConfig,
  type GasboostServiceConfig,
} from "../src/index.js";

it("allows independent declarations in both directions", () => {
  const service = {
    id: "workflow",
    dependencies: ["expense"],
    trustedClients: ["expense"],
  };
  expect(normalizeGasboostConfig({ service })).toEqual({ service });
});

it.each(
  [
    null,
    [],
    {},
    { id: " " },
    { id: "a/b" },
    { id: "a".repeat(129) },
    { id: "a", dependences: [] },
    { id: "a", trustedClients: null },
    { id: "a", dependencies: "b" },
    { id: "a", dependencies: ["__proto__"] },
    { id: "a", dependencies: ["a"] },
    { id: "a", trustedClients: ["b", "b"] },
    { id: "a", dependencies: [42] },
  ].map((service) => ({ service })),
)("rejects invalid service %#", ({ service }) => {
  expect(() =>
    normalizeGasboostConfig({ service: service as GasboostServiceConfig }),
  ).toThrow(/service/);
});
