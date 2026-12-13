import { fork } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';

const driver = `data:text/javascript,${encodeURIComponent(`
  export async function connectAsync(options) {
    process.send({ options });
    return {};
  }
`)}`;

it.each([
  { secure: true, port: 443, parameter: 'https_port', expected: '443' },
  { secure: false, port: 1025, parameter: 'dbs_port', expected: '1025' },
  { secure: true, port: 8443, parameter: 'https_port', expected: '8443' },
  { secure: false, parameter: 'dbs_port', expected: '1025' },
  { secure: true, parameter: 'https_port', expected: '443' },
  { secure: false, port: 443, parameter: 'dbs_port', expected: '443' },
])('sends only $parameter=$expected for Teradata with secure=$secure and port=$port', async (test) => {
  const child = fork(new URL('./worker.ts', import.meta.url), [], {
    execArgv: [],
    serialization: 'advanced',
  });
  const exited = once(child, 'exit');
  let options: Record<string, unknown> | undefined;
  child.on('message', (message: { id?: number; options?: Record<string, unknown> }) => {
    if (message.options) options = message.options;
    if (message.id === 1) child.disconnect();
  });
  try {
    child.send({
      id: 1,
      action: 'open',
      url: driver,
      connection: {
        kind: 'teradata',
        host: 'db.example.com',
        user: 'reader',
        secure: test.secure,
        ...('port' in test ? { port: test.port } : {}),
      },
      secrets: {},
      timeoutMs: 5000,
    });
    expect(await exited).toEqual([0, null]);
    expect(options).toMatchObject({
      sslmode: test.secure ? 'VERIFY-FULL' : 'DISABLE',
      [test.parameter]: test.expected,
    });
    expect(options).not.toHaveProperty(test.secure ? 'dbs_port' : 'https_port');
    expect(options?.dbs_port).not.toBe(options?.https_port);
  } finally {
    if (child.connected) child.kill();
  }
});
