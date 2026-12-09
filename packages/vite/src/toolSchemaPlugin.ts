import path from "node:path";
import MagicString from "magic-string";
import ts from "typescript6";
import type { Plugin } from "vite";
import { ToolCompiler } from "./toolCompiler";
import { ToolSchema, type Schema } from "./toolSchema";

type SchemaFields = Record<string, Schema>;

function isAgentDefine(checker: ts.TypeChecker, compiler: ToolCompiler, expression: ts.Expression): boolean {
  const symbol = checker.getSymbolAtLocation(expression);
  if (!symbol) return false;

  // Follow aliases and re-exports. Also honor consumers' TypeScript paths
  // aliases when the original import names the public tool package.
  const imported = symbol.declarations?.some((declaration) => {
    if (!ts.isImportSpecifier(declaration)) return false;
    const module = declaration.parent.parent.parent.moduleSpecifier;
    return ts.isStringLiteral(module) && module.text === "@gasboost/tool" &&
      (declaration.propertyName ?? declaration.name).text === "toolDefine";
  });
  if (imported) return true;

  const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  return target.getName() === "toolDefine" && compiler.fromPackage(target, "@gasboost/tool");
}

export function toolSchemaPlugin(kind: "agent" | "mcp", tsconfig?: string): Plugin {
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
      const { checker, source } = activeCompiler.analyze(file, code);
      const edits = new MagicString(code);

      const fields = (definition: ts.Type, name: string, location: ts.Node): SchemaFields => {
        try {
          const keys = kind === "agent" ? ["parameters"] : ["inputSchema", "outputSchema"];
          for (const key of keys) {
            if (definition.getProperty(key)) throw new Error(`Generated field "${key}" is already declared.`);
          }
          const handler = definition.getProperty("handler");
          if (!handler) throw new Error("Tool definition requires a handler.");
          const handlerType = checker.getTypeOfSymbolAtLocation(handler, location);
          const generator = new ToolSchema(checker, location);
          const { schema, result } = generator.input(handlerType, kind === "agent" ? 1 : 2);
          if (kind === "agent") return { parameters: schema };
          const outputSchema = generator.mcpOutput(result);
          return outputSchema ? { inputSchema: schema, outputSchema } : { inputSchema: schema };
        } catch (error) {
          const { line, character } = source.getLineAndCharacterOfPosition(location.getStart(source));
          throw new Error(`${file}:${line + 1}:${character + 1} Tool ${JSON.stringify(name)}: ${(error as Error).message}`);
        }
      };

      const schemaLiteral = (value: unknown) => `JSON.parse(${JSON.stringify(JSON.stringify(value))})`;
      const wrap = (value: ts.Expression, prefix: string, suffix: string) => {
        edits.appendLeft(value.getStart(source), prefix);
        edits.prependRight(value.getEnd(), suffix);
      };

      const batch = (value: ts.Expression) => {
        const type = checker.getTypeAtLocation(value);
        const properties = type.getProperties();
        if (
          !(type.flags & ts.TypeFlags.Object) ||
          checker.getIndexInfosOfType(type).length ||
          properties.some((property) =>
            property.flags & ts.SymbolFlags.Optional || property.escapedName.toString().startsWith("__@"),
          )
        ) {
          this.error("Tool sets must retain a statically known object type with named, required Tool definitions.", value.getStart(source));
        }

        const schemas = Object.fromEntries(properties.map((property) => [
          property.getName(),
          fields(checker.getTypeOfSymbolAtLocation(property, value), property.getName(), value),
        ]));

        // Preserve evaluation order and the original definitions. It is legal
        // to reuse the same definition object at multiple registration sites.
        wrap(
          value,
          `((definitions, schemas) => Object.fromEntries(Object.entries(definitions).map(([name, definition]) => {
            if (!Object.prototype.hasOwnProperty.call(schemas, name)) {
              throw new Error("No generated schema for Tool " + JSON.stringify(name));
            }
            return [name, { ...definition, ...schemas[name] }];
          })))(`,
          `, ${schemaLiteral(schemas)})`,
        );
      };

      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const expression = node.expression;
          if (kind === "agent") {
            const [value] = node.arguments;
            if (value && isAgentDefine(checker, activeCompiler, expression)) {
              batch(value);
            }
          } else {
            const member = ts.isPropertyAccessExpression(expression)
              ? expression.name
              : ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)
                ? expression.argumentExpression
                : undefined;
            if (member && (member.text === "tool" || member.text === "tools")) {
              const symbol = checker.getSymbolAtLocation(member);
              if (activeCompiler.fromPackage(symbol, "@gasboost/mcp")) {
                const [first, definition] = node.arguments;
                if (!first || (member.text === "tool" && !definition) || node.arguments.some(ts.isSpreadElement)) {
                  this.error("Pass the Tool definition or Tool set directly to McpServer.", node.getStart(source));
                }
                if (member.text === "tools") batch(first);
                if (member.text === "tool" && definition) {
                  const name = ts.isStringLiteralLike(first) ? first.text : first.getText(source);
                  const schemas = fields(checker.getTypeAtLocation(definition), name, definition);
                  wrap(definition, "({ ...(", `), ...${schemaLiteral(schemas)} })`);
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };

      visit(source);
      if (edits.hasChanged()) {
        return {
          code: edits.toString(),
          map: edits.generateMap({ source: id, includeContent: true, hires: true }),
        };
      }
    },
  };
}
