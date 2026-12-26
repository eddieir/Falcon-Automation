import {useState, type FormEvent} from 'react';
import {VStack, HStack} from '@astryxdesign/core/Layout';
import {Text, Heading} from '@astryxdesign/core/Text';
import {TextInput} from '@astryxdesign/core/TextInput';
import {TextArea} from '@astryxdesign/core/TextArea';
import {Button} from '@astryxdesign/core/Button';
import Footer from './Footer';

const EMPTY = {name: '', email: '', app: '', problem: ''};

// A Netlify form: Netlify reads it from the prerendered HTML and emails each submission.
function DemoRequest() {
  const [fields, setFields] = useState(EMPTY);
  const [state, setState] = useState<'idle' | 'sending' | 'sent' | 'failed'>('idle');
  const [checked, setChecked] = useState(false);
  const set = (key: keyof typeof EMPTY, max = 1500) => (v: string) => setFields((f) => ({...f, [key]: v.slice(0, max)}));
  const missing = {
    name: !fields.name.trim(),
    email: !/^\S+@\S+\.\S+$/.test(fields.email.trim()),
    problem: !fields.problem.trim(),
  };
  const error = (key: keyof typeof missing, message: string) => (checked && missing[key] ? {type: 'error' as const, message} : undefined);

  async function send(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setChecked(true);
    if (missing.name || missing.email || missing.problem) return;
    const body = new URLSearchParams(new FormData(e.currentTarget) as unknown as Record<string, string>);
    setState('sending');
    try {
      const res = await fetch('/', {method: 'POST', headers: {'Content-Type': 'application/x-www-form-urlencoded'}, body});
      setState(res.ok ? 'sent' : 'failed');
    } catch {
      setState('failed');
    }
  }

  return (
    <section className="shell stage" aria-labelledby="request-title">
      <VStack gap={4}>
        <Heading level={1} id="request-title">Request a demo</Heading>
        <p>Bring one flaky suite and we run Falcon on it with you.</p>
        <Text type="supporting" color="secondary">Netlify, our host, stores your request and emails it to the maintainer. We use it only to reply, and delete it if you ask in your answer.</Text>
      </VStack>
      <div>
          {state === 'sent' ? (
            <p role="status">Your request is sent. We will reply by email.</p>
          ) : (
            <form name="demo-request" method="POST" data-netlify="true" netlify-honeypot="bot-field" noValidate onSubmit={send}>
              <VStack gap={3}>
                <input type="hidden" name="form-name" value="demo-request" />
                <p hidden><label>Leave this empty <input name="bot-field" /></label></p>
                <TextInput label="Name" htmlName="name" isRequired autoComplete="name" value={fields.name} onChange={set('name', 100)} status={error('name', 'Enter your name')} />
                <TextInput label="Email" type="email" htmlName="email" isRequired autoComplete="email" value={fields.email} onChange={set('email', 254)} status={error('email', 'Enter a valid email address')} />
                <TextInput label="App or stack" htmlName="app" value={fields.app} onChange={set('app', 200)} />
                <TextArea label="What would you like help with?" htmlName="problem" isRequired rows={4} htmlMaxLength={1500} value={fields.problem} onChange={set('problem')} status={error('problem', 'Tell us what you need help with')} />
                {state === 'failed' && <p role="alert">That did not send. Please try again.</p>}
                <HStack><Button label="Send request" type="submit" variant="primary" size="lg" isLoading={state === 'sending'} /></HStack>
              </VStack>
            </form>
          )}
      </div>
    </section>
  );
}

export default function RequestDemo() {
  return (
    <div className="page">
      <main>
        <DemoRequest />
      </main>
      <Footer />
    </div>
  );
}
