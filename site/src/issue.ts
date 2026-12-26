export const NEW_ISSUE = 'https://github.com/eddieir/Falcon-Automation/issues/new';

const KINDS = {
  bug: {template: 'bug_report.md', labels: 'bug', heading: 'Problem'},
  idea: {template: 'feature_request.md', labels: 'enhancement', heading: 'Problem or use case'},
};

export function issueUrl(kind: keyof typeof KINDS, title: string, details: string) {
  const {template, labels, heading} = KINDS[kind];
  const fields = Object.entries({template, labels, title: title.trim(), body: details.trim() && `## ${heading}\n${details.trim()}`})
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}=${encodeURIComponent(v as string)}`);
  return `${NEW_ISSUE}?${fields.join('&')}`;
}
