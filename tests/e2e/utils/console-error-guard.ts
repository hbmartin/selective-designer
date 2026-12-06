import type { ConsoleMessage, Page, TestInfo } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

type BrowserIssue = {
  at: string;
  kind: 'console.error' | 'pageerror';
  location?: ReturnType<ConsoleMessage['location']>;
  stack?: string | null;
  text: string;
  url: string;
};

const allowedConsoleErrors = [
  /The Content Security Policy directive 'upgrade-insecure-requests' is ignored when delivered in a report-only policy\./,
  /Firefox can’t establish a connection to the server at http:\/\/localhost:3000\/__tsd\/console-pipe\/sse\./,
] as const;

const isAllowedConsoleError = (text: string) =>
  allowedConsoleErrors.some((pattern) => pattern.test(text));

const isModuleLoadError = (text: string) =>
  text.startsWith('error loading dynamically imported module: ') ||
  text === 'Importing a module script failed.';

const webKitDevEntry = '/@id/virtual:tanstack-start-dev-client-entry';
const isAbortedFont = (text: string) =>
  text.includes('downloadable font: download failed') &&
  text.includes('status=2152398850');

const isCancelledRequest = (error: string) =>
  /ERR_ABORTED|NS_BINDING_ABORTED|cancelled|canceled/iu.test(error);

const writeIssues = async (
  testInfo: TestInfo,
  label: string,
  issues: BrowserIssue[]
) => {
  if (issues.length === 0) {
    return;
  }

  const path = testInfo.outputPath(`${label}.json`);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(issues, null, 2));

  await testInfo.attach(`${label}.json`, {
    contentType: 'application/json',
    path,
  });
};

export function installConsoleErrorGuard(page: Page, testInfo: TestInfo) {
  const issues: BrowserIssue[] = [];
  const cancelledRequests: {
    url: string;
    time: number;
    resourceType: string;
  }[] = [];
  const failedScripts: number[] = [];
  const navigations: number[] = [];
  page.on('request', (request) => {
    if (
      request.isNavigationRequest() &&
      request.resourceType() === 'document'
    ) {
      navigations.push(Date.now());
    }
  });
  page.on('requestfailed', (request) => {
    if (
      ['script', 'font'].includes(request.resourceType()) &&
      isCancelledRequest(request.failure()?.errorText ?? '')
    ) {
      cancelledRequests.push({
        url: request.url(),
        time: Date.now(),
        resourceType: request.resourceType(),
      });
    }
  });
  page.on('response', (response) => {
    if (
      response.request().resourceType() === 'script' &&
      response.status() >= 400
    ) {
      failedScripts.push(Date.now());
    }
  });

  const unexpectedIssues = () =>
    issues.filter((issue) => {
      const isModule =
        issue.kind === 'pageerror' && isModuleLoadError(issue.text);
      const isFont =
        issue.kind === 'console.error' && isAbortedFont(issue.text);
      if (!isModule && !isFont) return true;
      const time = Date.parse(issue.at);
      const near = (other: number) => Math.abs(other - time) < 1000;
      if (!navigations.some(near) || failedScripts.some(near)) return true;

      // WebKit reports the dev bootstrap instead of the cancelled dependency.
      const isWebKitBootstrap =
        testInfo.project.name === 'webkit' &&
        issue.stack?.includes(webKitDevEntry);
      return !cancelledRequests.some(
        (request) =>
          near(request.time) &&
          (isFont
            ? request.resourceType === 'font'
            : request.resourceType === 'script') &&
          (issue.text.includes(request.url) ||
            issue.stack?.includes(request.url) ||
            isWebKitBootstrap)
      );
    });

  page.on('console', (message) => {
    if (message.type() !== 'error') {
      return;
    }

    const text = message.text();
    if (isAllowedConsoleError(text)) {
      return;
    }

    issues.push({
      at: new Date().toISOString(),
      kind: 'console.error',
      location: message.location(),
      text,
      url: page.url(),
    });
  });

  page.on('pageerror', (error) => {
    issues.push({
      at: new Date().toISOString(),
      kind: 'pageerror',
      stack: error.stack ?? null,
      text: error.message,
      url: page.url(),
    });
  });

  const attach = (label = 'browser-console-issues') =>
    writeIssues(testInfo, label, unexpectedIssues());

  return {
    attach,
    assertNoUnexpectedIssues: async () => {
      const unexpected = unexpectedIssues();
      if (unexpected.length === 0) {
        return;
      }

      await attach();
      throw new Error(
        [
          `Unexpected browser console issues in "${testInfo.title}".`,
          ...unexpected.map((issue) => `- ${issue.kind}: ${issue.text}`),
          'See the attached browser-console-issues.json artifact.',
        ].join('\n')
      );
    },
  };
}
