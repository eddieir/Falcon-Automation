export const ISSUE_FORM = 'https://github.com/eddieir/Falcon-Automation/issues/new?template=request-session.yml';

export function issueUrl(app: string, problem: string) {
  const fields = Object.entries({title: app.trim() && `Session request: ${app.trim()}`, app: app.trim(), problem: problem.trim()})
    .filter(([, v]) => v)
    .map(([k, v]) => `&${k}=${encodeURIComponent(v as string)}`);
  return ISSUE_FORM + fields.join('');
}
