import type { BrowserContext } from './accessibility';

export interface PolicyReport {
  directive: string;
  violatedDirective: string;
  disposition: SecurityPolicyViolationEventDisposition;
  documentURL: string;
  target: string;
  blocked: string;
  source: string;
  line: number;
  sample: string;
}

export async function policyViolations(context: BrowserContext): Promise<{ violations: PolicyReport[] }> {
  const violations: PolicyReport[] = [];
  await context.exposeBinding('recordPolicyViolation', (_source, detail: string) => {
    violations.push(JSON.parse(detail) as PolicyReport);
  });
  await context.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      void Reflect.get(
        window,
        'recordPolicyViolation',
      )(
        JSON.stringify({
          directive: event.effectiveDirective,
          violatedDirective: event.violatedDirective,
          disposition: event.disposition,
          documentURL: location.href,
          target: event.target instanceof Node ? event.target.nodeName : '',
          blocked: event.blockedURI,
          source: event.sourceFile,
          line: event.lineNumber,
          sample: event.sample,
        }),
      );
    });
  });
  return { violations };
}
