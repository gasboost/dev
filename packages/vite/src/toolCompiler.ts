import path from "node:path";
import ts from "typescript6";

// TypeScript 7 is the project compiler. This adapter uses the JS Compiler API
// from TypeScript 6 for Vite's semantic analysis.
export class ToolCompiler {
  private readonly project: ts.CreateProgramOptions;
  private readonly packageNames = new Map<string, string | undefined>();
  private program?: ts.Program;

  constructor(root: string, configOption?: string) {
    const configPath = configOption
      ? path.resolve(root, configOption)
      : ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json");
    if (!configPath) throw new Error(`No tsconfig.json found from ${root}.`);

    const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
      ...ts.sys,
      onUnRecoverableConfigFileDiagnostic(diagnostic) {
        throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"));
      },
    });
    if (!config) throw new Error(`Cannot read ${configPath}.`);
    // Solution configs and Vite entries may have no matching include glob.
    const errors = config.errors.filter((diagnostic) => diagnostic.code !== 18003);
    if (errors.length) throw new Error(ts.formatDiagnostics(errors, {
      getCanonicalFileName: (file) => file,
      getCurrentDirectory: ts.sys.getCurrentDirectory,
      getNewLine: () => ts.sys.newLine,
    }));

    this.project = {
      rootNames: config.fileNames,
      options: { ...config.options, strictNullChecks: true, noEmit: true },
      projectReferences: config.projectReferences,
    };
  }

  public analyze(file: string, code: string) {
    this.program ??= ts.createProgram(this.project);
    let program = this.program;
    // The Vite input owns edit offsets. Parse an overlay if an earlier plugin
    // changed it or if tsconfig excludes this module.
    if (program.getSourceFile(file)?.text !== code) {
      const host = ts.createCompilerHost(this.project.options);
      const readFile = host.readFile.bind(host);
      host.readFile = (name) => name === file ? code : readFile(name);
      program = ts.createProgram({
        ...this.project,
        rootNames: [...new Set([...this.project.rootNames, file])],
        host,
      });
    }
    const source = program.getSourceFile(file);
    if (!source) throw new Error(`Cannot analyze TypeScript source ${file}.`);
    return { source, checker: program.getTypeChecker() };
  }

  public fromPackage(symbol: ts.Symbol | undefined, packageName: string): boolean {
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
}
