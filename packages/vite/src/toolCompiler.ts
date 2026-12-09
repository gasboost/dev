import path from "node:path";
import ts from "typescript6";

// TypeScript 7 is the project compiler. This adapter uses the JS Compiler API
// from TypeScript 6 for Vite's semantic analysis.
export class ToolCompiler {
  private readonly config: ts.ParsedCommandLine;
  private readonly packageNames = new Map<string, string | undefined>();
  private program?: ts.Program;

  constructor(root: string, configOption?: string) {
    const configPath = configOption
      ? path.resolve(root, configOption)
      : ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
    if (!configPath) throw new Error(`No tsconfig.json found from ${root}.`);

    const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic: (diagnostic) => this.configError(diagnostic),
    });
    if (!config) throw new Error(`Cannot read ${configPath}.`);
    for (const diagnostic of config.errors) {
      // Solution configs and Vite entries may have no matching include glob.
      if (diagnostic.code !== 18003) this.configError(diagnostic);
    }
    this.config = config;
  }

  analyze(file: string, code: string) {
    this.program ??= this.createProgram();
    const original = this.program.getSourceFile(file);
    // The Vite input owns edit offsets. Parse an overlay if an earlier plugin
    // changed it or if tsconfig excludes this module.
    const program = original?.text === code ? this.program : this.createProgram(file, code);
    const source = program.getSourceFile(file);
    if (!source) throw new Error(`Cannot analyze TypeScript source ${file}.`);
    return { source, checker: program.getTypeChecker() };
  }

  fromPackage(symbol: ts.Symbol | undefined, packageName: string): boolean {
    return symbol?.declarations?.some((decl) => {
      const file = decl.getSourceFile().fileName;
      if (!this.packageNames.has(file)) {
        const manifest = ts.findConfigFile(path.dirname(file), ts.sys.fileExists, "package.json");
        const name = manifest ? JSON.parse(ts.sys.readFile(manifest) ?? "{}").name : undefined;
        this.packageNames.set(file, name);
      }
      return this.packageNames.get(file) === packageName;
    }) ?? false;
  }

  private createProgram(file?: string, code?: string) {
    const { fileNames, options, projectReferences } = this.config;
    const compilerOptions = { ...options, strictNullChecks: true, noEmit: true };
    const host = ts.createCompilerHost(compilerOptions);
    if (file !== undefined && code !== undefined) {
      const readFile = host.readFile.bind(host);
      host.readFile = (name) => name === file ? code : readFile(name);
    }
    return ts.createProgram({
      rootNames: file && !fileNames.includes(file) ? [...fileNames, file] : fileNames,
      options: compilerOptions,
      projectReferences,
      host,
    });
  }

  private configError(diagnostic: ts.Diagnostic): never {
    throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
  }
}
