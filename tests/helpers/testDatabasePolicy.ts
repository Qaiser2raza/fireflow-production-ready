export interface DatabaseTarget {
    host: string;
    port: number;
    database: string;
}

const LOCAL_TARGETS = new Set(['localhost:5432/fireflow_test']);
const CI_TARGETS = new Set([
    'localhost:5432/fireflow_test_ci',
    'localhost:5432/fireflow_gate',
]);
const DENIED_DATABASES = new Set(['fireflow_local', 'fireflow_restore_test']);

export function parseDatabaseTarget(connectionUrl: string): DatabaseTarget | null {
    try {
        const parsed = new URL(connectionUrl);
        if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') return null;
        const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
        if (!parsed.hostname || !database) return null;
        return {
            host: parsed.hostname.toLowerCase(),
            port: parsed.port ? Number(parsed.port) : 5432,
            database,
        };
    } catch {
        return null;
    }
}

function hasOnlySupportedQueryOptions(connectionUrl: string): boolean {
    try {
        const parsed = new URL(connectionUrl);
        const keys = [...parsed.searchParams.keys()];
        if (keys.some((key) => key !== 'schema')) return false;
        const schemas = parsed.searchParams.getAll('schema');
        return schemas.length === 0 || (schemas.length === 1 && schemas[0] === 'public');
    } catch {
        return false;
    }
}

function targetKey(target: DatabaseTarget): string {
    return `${target.host}:${target.port}/${target.database}`;
}

export function databaseTargetRejection(
    connectionUrl: string,
    options: { isProduction: boolean; isCi: boolean },
): string | null {
    if (options.isProduction) return 'NODE_ENV=production is not allowed for test execution.';

    const target = parseDatabaseTarget(connectionUrl);
    if (!target) return 'DATABASE_URL is missing or is not a valid PostgreSQL URL.';
    if (!hasOnlySupportedQueryOptions(connectionUrl)) return 'DATABASE_URL contains unsupported connection options.';
    if (DENIED_DATABASES.has(target.database)) return 'The configured database is explicitly denied for automated tests.';

    const key = targetKey(target);
    if (LOCAL_TARGETS.has(key)) return null;
    if (options.isCi && CI_TARGETS.has(key)) return null;
    return 'DATABASE_URL does not match an approved test database, host, and port.';
}

export function safeTargetLabel(connectionUrl: string): string {
    const target = parseDatabaseTarget(connectionUrl);
    return target ? `${target.host}:${target.port}/${target.database}` : '(unresolved target)';
}
