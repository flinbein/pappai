export type ProxyRule = {name:string; when:string; target:string; method:string; data:string};
export function proxyProgram(rules: ProxyRule[]): string;
export function restore(manifest: unknown): ProxyRule[] | undefined;
