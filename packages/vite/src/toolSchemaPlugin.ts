import path from "node:path";
import MagicString from "magic-string";
import ts from "typescript6";
import type { Plugin } from "vite";
import { ToolCompiler } from "./toolCompiler";
import { ToolDefinitionSchemas, type SchemaFields, type ToolKind } from "./toolSchema";

type Registration =
  | { kind: "single"; name: string; definition: ts.Expression }
  | { kind: "batch"; definitions: ts.Expression };

class ToolRegistrationCalls {
  constructor(
    private readonly checker: ts.TypeChecker,
    private readonly compiler: ToolCompiler,
    private readonly kind: ToolKind,
  ) {}

  public match(node: ts.CallExpression): Registration | undefined {
    const { expression, arguments: args } = node;
    const [first, definition] = args;

    if (this.kind === "agent") {
      const symbol = this.checker.getSymbolAtLocation(expression);
      const target = symbol && (symbol.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol);
      if (target?.getName() !== "toolDefine" || !this.compiler.fromPackage(target, "@gasboost/tool")) return;
      if (!first || ts.isSpreadElement(first)) throw new Error("Pass the Tool set directly to toolDefine().");
      return { kind: "batch", definitions: first };
    }

    const member = ts.isPropertyAccessExpression(expression)
      ? expression.name
      : ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)
        ? expression.argumentExpression
        : undefined;
    if (!member || (member.text !== "tool" && member.text !== "tools")) return;
    if (!this.compiler.fromPackage(this.checker.getSymbolAtLocation(member), "@gasboost/mcp")) return;
    if (!first || args.some(ts.isSpreadElement)) {
      throw new Error("Pass the Tool definition or Tool set directly to McpServer.");
    }

    if (member.text === "tools") return { kind: "batch", definitions: first };
    if (!definition) throw new Error("McpServer.tool() requires a Tool definition.");
    const name = ts.isStringLiteralLike(first) ? first.text : first.getText();
    return { kind: "single", name, definition };
  }
}

class ToolSchemaEdits {
  private readonly edits: MagicString;

  constructor(code: string, private readonly source: ts.SourceFile) {
    this.edits = new MagicString(code);
  }

  public single(definition: ts.Expression, fields: SchemaFields): void {
    const json = JSON.stringify(JSON.stringify(fields));
    this.edits.appendLeft(definition.getStart(this.source), "({ ...(");
    this.edits.prependRight(definition.getEnd(), `), ...JSON.parse(${json}) })`);
  }

  public batch(definitions: ts.Expression, schemas: Record<string, SchemaFields>): void {
    const json = JSON.stringify(JSON.stringify(schemas));
    // Evaluate the original expression once and preserve the definitions for
    // callers that reuse the objects at other registration sites.
    this.edits.appendLeft(
      definitions.getStart(this.source),
      `((definitions, schemas) => Object.fromEntries(Object.entries(definitions).map(([name, definition]) => {
        if (!Object.prototype.hasOwnProperty.call(schemas, name)) {
          throw new Error("No generated schema for Tool " + JSON.stringify(name));
        }
        return [name, { ...definition, ...schemas[name] }];
      })))(`,
    );
    this.edits.prependRight(definitions.getEnd(), `, JSON.parse(${json}))`);
  }

  public result(id: string) {
    if (this.edits.hasChanged()) {
      return {
        code: this.edits.toString(),
        map: this.edits.generateMap({ source: id, includeContent: true, hires: true }),
      };
    }
  }
}

export class ToolSchemaPlugin {
  constructor(private readonly kind: ToolKind, private readonly tsconfig?: string) {}

  public plugin(): Plugin {
    const { kind, tsconfig } = this;
    let root: string;
    let compiler: ToolCompiler | undefined;
    return {
      name: `gasboost:${kind}`,
      enforce: "pre",
      configResolved(config) {
        root = config.root;
        compiler = undefined;
      },
      watchChange() {
        compiler = undefined;
      },
      transform(code, id) {
        const file = id.split("?")[0];
        if (!path.isAbsolute(file) || !/\.[cm]?tsx?$/.test(file) || file.split(/[\\/]/).includes("node_modules")) {
          return;
        }
        if (kind === "mcp" && !/\btools?\b/.test(code)) return;

        const activeCompiler = compiler ??= new ToolCompiler(root, tsconfig);
        const { source, checker } = activeCompiler.analyze(file, code);
        const calls = new ToolRegistrationCalls(checker, activeCompiler, kind);
        const schemas = new ToolDefinitionSchemas(checker, kind);
        const edits = new ToolSchemaEdits(code, source);
        const pending: ts.Node[] = [source];

        while (pending.length) {
          const node = pending.pop()!;
          if (ts.isCallExpression(node)) {
            try {
              const registration = calls.match(node);
              if (registration?.kind === "single") {
                const { name, definition } = registration;
                edits.single(definition, schemas.forTool(name, checker.getTypeAtLocation(definition), definition));
              } else if (registration?.kind === "batch") {
                edits.batch(registration.definitions, schemas.forToolSet(registration.definitions));
              }
            } catch (error) {
              this.error((error as Error).message, node.getStart(source));
            }
          }
          ts.forEachChild(node, (child) => { pending.push(child); });
        }
        return edits.result(id);
      },
    };
  }
}
