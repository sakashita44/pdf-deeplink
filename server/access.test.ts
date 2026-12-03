import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type OutgoingHttpHeaders } from 'node:http';
import { connect, createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';

const MAIN = fileURLToPath(new URL('./main.ts', import.meta.url));
// 画面が文献の一覧を取得する API。アクセス制限が守る対象の代表として用いる。
const API = '/app/documents';

async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
    );
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return port;
}

async function startServer(
    t: TestContext,
    env: Record<string, string> = {},
): Promise<number> {
    const port = await freePort();
    const staticDir = mkdtempSync(path.join(tmpdir(), 'pdf-deeplink-static-'));
    writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html>');
    // 実行元の PDF_DEEPLINK_* が残っていると、既定値や取得方法の検査が変わり、アクセス制限と無関係に失敗する。
    const inherited = Object.fromEntries(
        Object.entries(process.env).filter(
            ([name]) => !name.startsWith('PDF_DEEPLINK_'),
        ),
    );
    const child = spawn(process.execPath, [MAIN], {
        env: {
            ...inherited,
            PDF_DEEPLINK_LISTEN: `127.0.0.1:${port}`,
            PDF_DEEPLINK_STATIC_DIR: staticDir,
            PDF_DEEPLINK_ZOTERO_ENDPOINT: `http://127.0.0.1:${await freePort()}`,
            PDF_DEEPLINK_ZOTERO_FILE_SOURCE: 'template',
            PDF_DEEPLINK_ZOTERO_FILE_PATH: '/api/users/0/items/{key}/file',
            ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<void>((resolve) =>
        child.on('exit', () => resolve()),
    );
    t.after(async () => {
        child.kill();
        await exited;
        rmSync(staticDir, { recursive: true, force: true });
    });
    await new Promise<void>((resolve, reject) => {
        let output = '';
        const timer = setTimeout(
            () => reject(new Error(`server did not start: ${output}`)),
            10_000,
        );
        child.stdout.on('data', (chunk: Buffer) => {
            output += chunk.toString();
            if (output.includes(`listening on http://127.0.0.1:${port}`)) {
                clearTimeout(timer);
                resolve();
            }
        });
        child.stderr.on('data', (chunk: Buffer) => {
            output += chunk.toString();
        });
        child.on('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`server exited (${code}): ${output}`));
        });
    });
    return port;
}

interface Reply {
    status: number;
    headers: Record<string, string | string[] | undefined>;
}

// node:http は Host ヘッダを自動で付けるため、Host を検証するケースでは setHost を無効にして明示的に渡す。
function send(
    port: number,
    {
        method = 'GET',
        path: target = '/',
        headers = {},
        host,
    }: {
        method?: string;
        path?: string;
        headers?: OutgoingHttpHeaders;
        host?: string;
    } = {},
): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const req = request(
            {
                host: '127.0.0.1',
                port,
                method,
                path: target,
                setHost: host === undefined,
                headers:
                    host === undefined ? headers : { ...headers, Host: host },
            },
            (res) => {
                res.resume();
                res.on('end', () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                    }),
                );
            },
        );
        req.on('error', reject);
        req.end();
    });
}

// HTTP/1.1 では Node.js 自身が Host のないリクエストを HTTP 400 で拒否するため、サーバの判定に届く HTTP/1.0 で送る。
function sendWithoutHost(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () =>
            socket.write('GET / HTTP/1.0\r\n\r\n'),
        );
        let data = '';
        socket.on('data', (chunk) => (data += chunk.toString()));
        socket.on('end', () =>
            resolve(Number(/^HTTP\/1\.\d (\d{3})/.exec(data)?.[1] ?? 0)),
        );
        socket.on('error', reject);
    });
}

async function status(
    port: number,
    options: Parameters<typeof send>[1],
): Promise<number> {
    return (await send(port, options)).status;
}

const crossSiteFetch = {
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Dest': 'empty',
};
const crossSiteNavigation = {
    'Sec-Fetch-Site': 'cross-site',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Dest': 'document',
};

test('Host: 許可したホスト名と完全に一致する場合だけ受け付け、ポート番号と大文字小文字は区別しない', async (t) => {
    const port = await startServer(t);
    assert.equal(await status(port, {}), 200);
    assert.equal(await status(port, { host: `LOCALHOST:${port}` }), 200);
    assert.equal(await status(port, { host: 'localhost:8443' }), 200);
    for (const host of ['evil.example', 'localhost.evil.example', '']) {
        assert.equal(await status(port, { host }), 403, host);
    }
    assert.equal(await status(port, { path: API, host: 'evil.example' }), 403);
    assert.equal(await sendWithoutHost(port), 403);
});

test('Host: PDF_DEEPLINK_ALLOWED_HOSTS を指定すると既定のホスト名は受け付けない', async (t) => {
    const port = await startServer(t, {
        PDF_DEEPLINK_ALLOWED_HOSTS: 'App.Example,other.example',
    });
    assert.equal(await status(port, { host: 'app.example' }), 200);
    assert.equal(await status(port, { host: 'OTHER.EXAMPLE' }), 200);
    assert.equal(await status(port, { host: 'localhost' }), 403);
    assert.equal(await status(port, { host: '127.0.0.1' }), 403);
});

test('Sec-Fetch-Site: same-origin と none 以外のリクエストを拒否する', async (t) => {
    const port = await startServer(t);
    for (const site of ['same-origin', 'none']) {
        const headers = { 'Sec-Fetch-Site': site };
        assert.equal(await status(port, { headers }), 200, site);
    }
    for (const site of ['cross-site', 'same-site', 'other']) {
        const headers = { 'Sec-Fetch-Site': site };
        assert.equal(await status(port, { headers }), 403, site);
        assert.equal(await status(port, { path: API, headers }), 403, site);
    }
    assert.equal(await status(port, { headers: crossSiteFetch }), 403);
    assert.equal(
        await status(port, {
            headers: { ...crossSiteNavigation, 'Sec-Fetch-Dest': 'iframe' },
        }),
        403,
    );
});

test('Sec-Fetch-Site: 他サイトからの文書遷移は /app/ 配下以外に限って受け付ける', async (t) => {
    const port = await startServer(t);
    for (const target of ['/', '/view']) {
        const headers = crossSiteNavigation;
        assert.equal(
            await status(port, { path: target, headers }),
            200,
            target,
        );
    }
    assert.equal(
        await status(port, { path: API, headers: crossSiteNavigation }),
        403,
    );
});

test('画面の応答に frame-ancestors none を付け、iframe への埋め込みを禁止する', async (t) => {
    const port = await startServer(t);
    for (const target of ['/', '/view']) {
        const reply = await send(port, { path: target });
        assert.equal(reply.status, 200, target);
        const directives = String(reply.headers['content-security-policy'])
            .split(/[;,]/)
            .map((directive) => directive.trim())
            .filter((directive) => directive.startsWith('frame-ancestors'));
        assert.deepEqual(directives, ["frame-ancestors 'none'"], target);
    }
});

test('GET 以外のメソッドを HTTP 405 で拒否する', async (t) => {
    const port = await startServer(t);
    for (const method of ['POST', 'HEAD', 'PUT', 'DELETE', 'OPTIONS']) {
        assert.equal(await status(port, { method }), 405, method);
        assert.equal(await status(port, { method, path: API }), 405, method);
    }
});
