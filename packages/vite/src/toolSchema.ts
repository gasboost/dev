import type { JsonSchema } from "@gasboost/tool";
import ts from "typescript6";

export type ToolKind = "agent" | "mcp";
export type SchemaFields = Record<string, JsonSchema>;

export class ToolDefinitionSchemas {
  constructor(private readonly checker: ts.TypeChecker, private readonly kind: ToolKind) {}

  public forTool(name: string, definition: ts.Type, location: ts.Node): SchemaFields {
    try {
      const keys = this.kind === "agent" ? ["parameters"] : ["inputSchema", "outputSchema"];
      for (const key of keys) {
        if (definition.getProperty(key)) throw new Error(`Generated field "${key}" is already declared.`);
      }
      const handler = definition.getProperty("handler");
      if (!handler) throw new Error("Tool definition requires a handler.");
      const handlerType = this.checker.getTypeOfSymbolAtLocation(handler, location);
      const generator = new ToolHandlerSchema(this.checker, location);
      const { schema, result } = generator.input(handlerType, this.kind === "agent" ? 1 : 2);
      if (this.kind === "agent") return { parameters: schema };
      const outputSchema = generator.mcpOutput(result);
      return outputSchema ? { inputSchema: schema, outputSchema } : { inputSchema: schema };
    } catch (error) {
      const source = location.getSourceFile();
      const { line, character } = source.getLineAndCharacterOfPosition(location.getStart(source));
      throw new Error(`${source.fileName}:${line + 1}:${character + 1} Tool ${JSON.stringify(name)}: ${(error as Error).message}`);
    }
  }

  public forToolSet(value: ts.Expression): Record<string, SchemaFields> {
    const type = this.checker.getTypeAtLocation(value);
    const properties = type.getProperties();
    if (
      !(type.flags & ts.TypeFlags.Object) ||
      this.checker.getIndexInfosOfType(type).length ||
      properties.some((property) =>
        property.flags & ts.SymbolFlags.Optional || property.escapedName.toString().startsWith("__@"),
      )
    ) {
      throw new Error("Tool sets must retain a statically known object type with named, required Tool definitions.");
    }

    return Object.fromEntries(properties.map((property) => [
      property.getName(),
      this.forTool(property.getName(), this.checker.getTypeOfSymbolAtLocation(property, value), value),
    ]));
  }
}

class ToolHandlerSchema {
  private readonly converter: JsonSchemaConverter;

  constructor(private readonly checker: ts.TypeChecker, private readonly location: ts.Node) {
    this.converter = new JsonSchemaConverter(checker, location);
  }

  public input(handler: ts.Type, maxParameters: number): { schema: JsonSchema; result: ts.Type } {
    const signatures = handler.getCallSignatures();
    if (signatures.length !== 1) {
      throw new Error("Handler must have exactly one callable signature (overloads are unsupported).");
    }

    const signature = signatures[0];
    const parameters = signature.getParameters();
    const declaration = signature.getDeclaration();
    if (parameters.length > maxParameters || declaration?.parameters.some((param) => param.dotDotDotToken)) {
      throw new Error(
        maxParameters === 1
          ? "Agent handlers accept zero arguments or one input object."
          : "MCP handlers accept an input object and an optional Context argument.",
      );
    }

    const parameter = parameters[0];
    const schema = parameter
      ? this.converter.convert(this.checker.getTypeOfSymbolAtLocation(parameter, this.location), true)
      : { type: "object", properties: {}, required: [], additionalProperties: false };
    if (schema.type !== "object") throw new Error("Handler input must be a JSON object.");
    return { schema, result: signature.getReturnType() };
  }

  public mcpOutput(type: ts.Type): JsonSchema | undefined {
    const kinds = new Set<JsonSchema["type"]>();
    const pending = [type];
    while (pending.length) {
      const resolved = this.converter.resolve(pending.pop()!);
      if (resolved.isUnion()) {
        pending.push(...resolved.types);
        continue;
      }
      const then = this.checker.getPropertyOfType(resolved, "then");
      if (then) {
        const thenType = this.checker.getTypeOfSymbolAtLocation(then, this.location);
        const candidates = thenType.isUnion() ? thenType.types : [thenType];
        if (candidates.some((candidate) => this.converter.resolve(candidate).getCallSignatures().length)) {
          throw new Error("MCP handlers must return synchronously. Promise and thenable results are unsupported.");
        }
      }
      if (resolved.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) {
        kinds.add(undefined);
      } else {
        kinds.add(this.converter.convert(resolved).type);
      }
    }

    if (!kinds.has("object")) return undefined;
    if (kinds.size > 1) {
      throw new Error("MCP handlers cannot mix object results with arrays, primitives or void in the return type.");
    }
    return this.converter.convert(type);
  }
}

class JsonSchemaConverter {
  private readonly ancestors = new Set<ts.Type>();
  private readonly object: JsonObjectSchema;

  constructor(private readonly checker: ts.TypeChecker, location: ts.Node) {
    this.object = new JsonObjectSchema(checker, location);
  }

  public resolve(type: ts.Type): ts.Type {
    if (!(type.flags & ts.TypeFlags.TypeParameter)) return type;
    const constraint = this.checker.getBaseConstraintOfType(type);
    if (!constraint) throw new Error("Unconstrained generic types are unsupported.");
    return constraint;
  }

  public convert(original: ts.Type, allowUndefined = false): JsonSchema {
    const type = this.resolve(original);
    if (this.ancestors.has(type)) {
      throw new Error(`Recursive types are unsupported: ${this.checker.typeToString(type)}.`);
    }

    this.ancestors.add(type);
    try {
      if (type.flags & ts.TypeFlags.Boolean) return { type: "boolean" };
      if (type.isUnion()) {
        const members = allowUndefined
          ? type.types.filter((member) => !(member.flags & ts.TypeFlags.Undefined))
          : type.types;
        const schemas = members.map((member) => this.convert(member));
        if (schemas.length === 1) return schemas[0];
        if (schemas.every((schema) => schema.type === "object")) return { type: "object", anyOf: schemas };
        const firstType = schemas[0].type;
        if (firstType && schemas.every((schema) => schema.type === firstType && schema.enum)) {
          return { type: firstType, enum: schemas.flatMap((schema) => schema.enum ?? []) };
        }
        return { anyOf: schemas };
      }

      if (type.isStringLiteral()) return { type: "string", enum: [type.value] };
      if (type.isNumberLiteral()) return { type: "number", enum: [type.value] };
      if (type.flags & ts.TypeFlags.BooleanLiteral) {
        return { type: "boolean", enum: [this.checker.typeToString(type) === "true"] };
      }
      if (type.flags & ts.TypeFlags.String) return { type: "string" };
      if (type.flags & ts.TypeFlags.Number) return { type: "number" };
      if (type.flags & ts.TypeFlags.Null) return { type: "null" };

      if (this.checker.isArrayType(type)) {
        const [item] = this.checker.getTypeArguments(type as ts.TypeReference);
        if (item) return { type: "array", items: this.convert(item) };
      }
      const symbol = type.getSymbol();
      if (
        !(type.flags & ts.TypeFlags.Object) ||
        this.checker.isTupleType(type) ||
        (symbol && symbol.flags & ts.SymbolFlags.Class) ||
        type.getCallSignatures().length ||
        type.getConstructSignatures().length
      ) {
        throw new Error(`Unsupported JSON Schema type: ${this.checker.typeToString(type)}.`);
      }
      return this.object.convert(type, this);
    } finally {
      this.ancestors.delete(type);
    }
  }
}

class JsonObjectSchema {
  constructor(private readonly checker: ts.TypeChecker, private readonly location: ts.Node) {}

  public convert(type: ts.Type, converter: JsonSchemaConverter): JsonSchema {
    const properties = this.checker.getPropertiesOfType(type);
    const required: string[] = [];
    const entries: [string, JsonSchema][] = [];
    const indexes = this.checker.getIndexInfosOfType(type);
    for (const property of properties) {
      if (property.escapedName.toString().startsWith("__@")) {
        throw new Error(`Symbol properties are unsupported: ${this.checker.typeToString(type)}.`);
      }
      const name = property.getName();
      const optional = Boolean(property.flags & ts.SymbolFlags.Optional);
      const propertyType = this.checker.getTypeOfSymbolAtLocation(property, this.location);
      // TS represents omitted fields in inferred object unions as optional
      // undefined properties. A closed schema already requires their absence.
      if (optional && !indexes.length && propertyType.flags & ts.TypeFlags.Undefined) continue;
      if (!optional) required.push(name);
      try {
        entries.push([name, converter.convert(propertyType, optional)]);
      } catch (error) {
        throw new Error(`Property ${JSON.stringify(name)}: ${(error as Error).message}`);
      }
    }
    if (indexes.some((index) => index.keyType.flags !== ts.TypeFlags.String)) {
      throw new Error(`Only string index signatures are supported: ${this.checker.typeToString(type)}.`);
    }

    return {
      type: "object",
      properties: Object.fromEntries(entries),
      required,
      additionalProperties: indexes.length ? converter.convert(indexes[0].type) : false,
    };
  }
}
