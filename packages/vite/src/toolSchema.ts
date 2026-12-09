import ts from "typescript6";

// The provider-neutral subset shared with @gasboost/tool's JsonSchema.
export type Schema = {
  type?: "object" | "array" | "string" | "number" | "boolean" | "null";
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: (string | number | boolean | null)[];
  anyOf?: Schema[];
  additionalProperties?: boolean | Schema;
};

export function emptyObjectSchema(): Schema {
  return { type: "object", properties: {}, required: [], additionalProperties: false };
}

export class ToolSchema {
  private readonly ancestors = new Set<ts.Type>();

  constructor(private readonly checker: ts.TypeChecker, private readonly location: ts.Node) {}

  input(handler: ts.Type, maxParameters: number): { schema: Schema; result: ts.Type } {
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
      ? this.convert(this.checker.getTypeOfSymbolAtLocation(parameter, this.location), true)
      : emptyObjectSchema();
    if (schema.type !== "object") throw new Error("Handler input must be a JSON object.");
    return { schema, result: signature.getReturnType() };
  }

  mcpOutput(type: ts.Type): Schema | undefined {
    const kinds = new Set<Schema["type"]>();
    const collect = (member: ts.Type): void => {
      const resolved = this.constraint(member);
      const then = this.checker.getPropertyOfType(resolved, "then");
      if (then) {
        const thenType = this.checker.getTypeOfSymbolAtLocation(then, this.location);
        const candidates = thenType.isUnion() ? thenType.types : [thenType];
        if (candidates.some((candidate) => this.constraint(candidate).getCallSignatures().length)) {
          throw new Error("MCP handlers must return synchronously. Promise and thenable results are unsupported.");
        }
      }
      if (resolved.isUnion()) {
        resolved.types.forEach(collect);
      } else if (resolved.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)) {
        kinds.add(undefined);
      } else {
        kinds.add(this.convert(resolved).type);
      }
    };

    collect(type);
    if (!kinds.has("object")) return undefined;
    if (kinds.size > 1) {
      throw new Error("MCP handlers cannot mix object results with arrays, primitives or void in the return type.");
    }
    return this.convert(type);
  }

  private constraint(type: ts.Type): ts.Type {
    if (!(type.flags & ts.TypeFlags.TypeParameter)) return type;
    const constraint = this.checker.getBaseConstraintOfType(type);
    if (!constraint) throw new Error("Unconstrained generic types are unsupported.");
    return constraint;
  }

  private convert(original: ts.Type, allowUndefined = false): Schema {
    const type = this.constraint(original);
    if (this.ancestors.has(type)) throw this.unsupported(type, "Recursive types are unsupported");
    this.ancestors.add(type);
    try {
      return this.convertType(type, allowUndefined);
    } finally {
      this.ancestors.delete(type);
    }
  }

  private convertType(type: ts.Type, allowUndefined: boolean): Schema {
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
      throw this.unsupported(type);
    }
    return this.object(type);
  }

  private object(type: ts.Type): Schema {
    const properties = this.checker.getPropertiesOfType(type);
    const required: string[] = [];
    const entries: [string, Schema][] = [];
    const indexes = this.checker.getIndexInfosOfType(type);
    for (const property of properties) {
      if (property.escapedName.toString().startsWith("__@")) {
        throw this.unsupported(type, "Symbol properties are unsupported");
      }
      const name = property.getName();
      const optional = Boolean(property.flags & ts.SymbolFlags.Optional);
      const propertyType = this.checker.getTypeOfSymbolAtLocation(property, this.location);
      // TS represents omitted fields in inferred object unions as optional
      // undefined properties. A closed schema already requires their absence.
      if (optional && !indexes.length && propertyType.flags & ts.TypeFlags.Undefined) continue;
      if (!optional) required.push(name);
      try {
        entries.push([name, this.convert(propertyType, optional)]);
      } catch (error) {
        throw new Error(`Property ${JSON.stringify(name)}: ${(error as Error).message}`);
      }
    }
    if (indexes.some((index) => index.keyType.flags !== ts.TypeFlags.String)) {
      throw this.unsupported(type, "Only string index signatures are supported");
    }

    return {
      type: "object",
      properties: Object.fromEntries(entries),
      required,
      additionalProperties: indexes.length ? this.convert(indexes[0].type) : false,
    };
  }

  private unsupported(type: ts.Type, reason = "Unsupported JSON Schema type"): Error {
    return new Error(`${reason}: ${this.checker.typeToString(type)}.`);
  }
}
