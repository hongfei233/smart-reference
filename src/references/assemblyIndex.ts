import * as path from 'node:path';
import * as vscode from 'vscode';
import { XMLParser } from 'fast-xml-parser';
import { ReferenceAssembly } from '../models/referenceModels';
import { runLimited } from './referenceService';

/** 描述项目中用于确定程序集归属的显式编译项。 */
interface ProjectXml {
    Project?: {
        PropertyGroup?: { AssemblyName?: string; '@_Condition'?: string }[];
        ItemGroup?: { Compile?: { '@_Include'?: string; '@_Condition'?: string }[]; '@_Condition'?: string }[];
    };
}

/** 根据工作区项目的显式编译项建立文件到程序集的索引。 */
export class AssemblyIndex {
    private readonly files: Map<string, ReferenceAssembly[]> = new Map();

    /** 每次查询重新读取项目文件并在查询失效时停止构建。 */
    public static async load(current: () => boolean): Promise<AssemblyIndex> {
        const index: AssemblyIndex = new AssemblyIndex();
        const projects: vscode.Uri[] = await vscode.workspace.findFiles('**/*.csproj', '**/{Library,Temp,Logs,obj,bin,node_modules,.git,.vscode-test}/**')
            .then(undefined, (): vscode.Uri[] => []);
        const parser: XMLParser = new XMLParser({
            ignoreAttributes: false, parseTagValue: false, removeNSPrefix: true,
            isArray: (name: string): boolean => ['PropertyGroup', 'ItemGroup', 'Compile'].includes(name)
        });
        await runLimited(projects, 4, current, async (uri: vscode.Uri): Promise<void> => {
            try {
                const opened: vscode.TextDocument | undefined = vscode.workspace.textDocuments.find((document): boolean => document.uri.toString() === uri.toString() && !document.isClosed);
                const text: string = opened?.getText() ?? Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
                if (!current()) {
                    return;
                }
                const xml: ProjectXml = parser.parse(text, true) as ProjectXml;
                const names: string[] = (xml.Project?.PropertyGroup ?? [])
                    .filter((group): boolean => !group['@_Condition'])
                    .map((group): string => group.AssemblyName ?? '')
                    .filter((name): boolean => Boolean(name) && !name.includes('$('));
                const name: string | undefined = names.at(-1);
                if (!name) {
                    return;
                }
                const assembly: ReferenceAssembly = {
                    id: AssemblyIndex.key(uri), name,
                    workspace: vscode.workspace.getWorkspaceFolder(uri)?.name ?? '工作区外'
                };
                for (const group of xml.Project?.ItemGroup ?? []) {
                    if (group['@_Condition']) {
                        continue;
                    }
                    for (const entry of group.Compile ?? []) {
                        const include: string | undefined = entry['@_Include'];
                        if (!include || entry['@_Condition'] || /[*?;$%]/.test(include)) {
                            continue;
                        }
                        const source: vscode.Uri = uri.scheme === 'file'
                            ? vscode.Uri.file(path.resolve(path.dirname(uri.fsPath), include.replace(/\\/g, '/')))
                            : vscode.Uri.joinPath(uri, '..', include.replace(/\\/g, '/'));
                        const key: string = AssemblyIndex.key(source);
                        const assemblies: ReferenceAssembly[] = index.files.get(key) ?? [];
                        if (!assemblies.some((candidate): boolean => candidate.id === assembly.id)) {
                            assemblies.push(assembly);
                            index.files.set(key, assemblies);
                        }
                    }
                }
            } catch {
                // 项目不可读或无法解析时，将相应结果保留在未识别程序集分组。
            }
        });
        for (const assemblies of index.files.values()) {
            assemblies.sort((left, right): number => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
        }
        return index;
    }

    /** 返回文件所属的全部已确认程序集。 */
    public get(uri: vscode.Uri): ReferenceAssembly[] {
        const folder: vscode.WorkspaceFolder | undefined = vscode.workspace.getWorkspaceFolder(uri);
        return this.files.get(AssemblyIndex.key(uri)) ?? [{
            id: `unknown:${folder ? AssemblyIndex.key(folder.uri) : 'external'}`,
            name: '未识别程序集', workspace: folder?.name ?? '工作区外'
        }];
    }

    /** 统一 Windows 文件路径大小写以匹配语言服务返回的 URI。 */
    private static key(uri: vscode.Uri): string {
        return uri.scheme === 'file' && process.platform === 'win32' ? uri.toString().toLowerCase() : uri.toString();
    }
}
