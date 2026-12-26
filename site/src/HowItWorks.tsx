import {useEffect, useRef, useState} from 'react';
import {VStack, HStack, StackItem, Card} from '@astryxdesign/core/Layout';
import {Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Badge} from '@astryxdesign/core/Badge';
import {Token} from '@astryxdesign/core/Token';
import {SegmentedControl, SegmentedControlItem} from '@astryxdesign/core/SegmentedControl';
import {MetadataList, MetadataListItem} from '@astryxdesign/core/MetadataList';
import {CodeDiff} from '@astryxdesign/core/CodeDiff';
import {Table} from '@astryxdesign/core/Table';
import {Divider} from '@astryxdesign/core/Divider';
import {BENCH, DIFF_AFTER, DIFF_BEFORE, EVIDENCE, NEW_SELECTOR, OLD_SELECTOR, STEPS} from './data';
import Footer from './Footer';

function useNarrow() {
  const q = '(max-width: 60rem)';
  const [narrow, setNarrow] = useState(false); // false matches the prerendered HTML; updated after mount
  useEffect(() => {
    const m = window.matchMedia(q);
    const on = () => setNarrow(m.matches);
    on();
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, []);
  return narrow;
}

// Focus inside an iframe never matches :focus on the iframe itself, so the frame marks it.
function FigureFrame({title, src}: {title: string; src: string}) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    const sync = () => setTimeout(() => setFocused(document.activeElement === ref.current), 0);
    window.addEventListener('blur', sync);
    window.addEventListener('focus', sync);
    document.addEventListener('focusin', sync);
    return () => { window.removeEventListener('blur', sync); window.removeEventListener('focus', sync); document.removeEventListener('focusin', sync); };
  }, []);
  return (
    <div className={focused ? 'figure-frame is-focused' : 'figure-frame'}>
      <iframe ref={ref} title={title} src={src} loading="lazy" />
    </div>
  );
}

function RunPanel() {
  const [view, setView] = useState('healed');
  return (
    <Card padding={0}>
      <VStack gap={0}>
        <HStack gap={3} vAlign="center" wrap="wrap" padding={4}>
          <StackItem size="fill">
            <VStack gap={0}>
              <Text type="label">Run on ai-agency, /news</Text>
              <Text type="supporting" color="secondary">7-step saved journey</Text>
            </VStack>
          </StackItem>
          <Badge variant="success" label="7 of 7 passed" />
          <Badge variant="info" label="1 healed" />
          <Badge variant="warning" label="1 pending review" />
        </HStack>
        <ol className="step-strip" aria-label="Journey steps">
          {STEPS.map((name, i) => (
            <li key={name} className={i === 0 ? 'is-healed' : 'is-passed'} title={name} aria-label={`Step ${i + 1}, ${name}: ${i === 0 ? 'healed, waiting for review' : 'passed'}`}>
              <span className="n">{String(i + 1).padStart(2, '0')}</span>
            </li>
          ))}
        </ol>
        <Divider />
        <HStack padding={3}>
          <SegmentedControl value={view} onChange={setView} label="Recovery outcome">
            <SegmentedControlItem value="healed" label="Healed" />
            <SegmentedControlItem value="refused" label="Refused" />
          </SegmentedControl>
        </HStack>
        <Divider />
        {view === 'healed' ? (
          <VStack gap={4} padding={4}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <StackItem size="fill"><Text type="label">Step 1: {STEPS[0]}</Text></StackItem>
              <Token label="pending_review" color="blue" size="sm" />
            </HStack>
            <MetadataList label={{position: 'start', width: 120}}>
              <MetadataListItem label="Saved selector"><span className="mono">{OLD_SELECTOR}</span> <Text type="supporting" color="secondary">0 matches</Text></MetadataListItem>
              <MetadataListItem label="Replacement"><span className="measured">{NEW_SELECTOR}</span> <Text type="supporting" color="secondary">1 match</Text></MetadataListItem>
            </MetadataList>
            <HStack gap={3} vAlign="center" wrap="wrap">
              <Button label="Review and approve" variant="primary" size="lg" href="/demo" />
              <Text type="supporting" color="secondary">Not reused until a person approves</Text>
            </HStack>
          </VStack>
        ) : (
          <VStack gap={4} padding={4}>
            <HStack gap={2} vAlign="center" wrap="wrap">
              <StackItem size="fill"><Text type="label">A control with no stable identity</Text></StackItem>
              <Token label="insufficient_identity_evidence" size="sm" />
            </HStack>
            <MetadataList label={{position: 'start', width: 120}}>
              <MetadataListItem label="Identity">No id and no test hook to prove it is the same control</MetadataListItem>
              <MetadataListItem label="Candidates">Not scored</MetadataListItem>
              <MetadataListItem label="Action">No click, no proposal</MetadataListItem>
              <MetadataListItem label="Step">Fails, and says why</MetadataListItem>
            </MetadataList>
            <Text type="supporting" color="secondary">Refusing is the correct result here. A red test beats a green run on the wrong button.</Text>
          </VStack>
        )}
      </VStack>
    </Card>
  );
}

function ApprovalCard() {
  const narrow = useNarrow();
  const [state, setState] = useState<'pending' | 'approved' | 'rejected'>('pending');
  return (
    <Card padding={0}>
      <VStack gap={0}>
        <HStack gap={3} vAlign="center" padding={4} wrap="wrap">
          <StackItem size="fill"><Text type="label">Proposal for step 1</Text></StackItem>
          {state === 'pending' && <Badge variant="warning" label="Waiting for a person" />}
          {state === 'approved' && <Badge variant="success" label="Approved for this step" />}
          {state === 'rejected' && <Badge variant="error" label="Rejected" />}
        </HStack>
        <Divider />
        <Table
          density="compact"
          idKey="k"
          data={EVIDENCE.map(([k, v, s]) => ({k, v, s}))}
          columns={narrow ? [
            {key: 'k', header: 'Evidence', renderCell: (r: {k: string; v: string}) => <VStack gap={1}><Text>{r.k}</Text><span className="mono">{r.v}</span></VStack>},
            {key: 's', header: 'Change', renderCell: (r: {s: string}) => <Badge variant={r.s === 'kept' ? 'success' : 'warning'} label={r.s} />},
          ] : [
            {key: 'k', header: 'Evidence'},
            {key: 'v', header: 'Value', renderCell: (r: {v: string}) => <span className="mono">{r.v}</span>},
            {key: 's', header: 'Change', renderCell: (r: {s: string}) => <Badge variant={r.s === 'kept' ? 'success' : 'warning'} label={r.s} />},
          ]}
        />
        <Divider />
        <HStack gap={3} padding={4} vAlign="center" wrap="wrap">
          {state === 'pending' ? (
            <>
              <Button label="Approve" variant="primary" size="lg" onClick={() => setState('approved')} />
              <Button label="Reject" variant="secondary" size="lg" onClick={() => setState('rejected')} />
              <Text type="supporting" color="secondary">Logged with your name and time</Text>
            </>
          ) : (
            <>
              <Text type="supporting" color="secondary">
                {state === 'approved' ? 'The next run reuses it and logs approved_reuse.' : 'Falcon will not reuse it. The step keeps failing until the test is fixed.'}
              </Text>
              <Button label="Undo" variant="ghost" onClick={() => setState('pending')} />
            </>
          )}
        </HStack>
      </VStack>
    </Card>
  );
}

const reuseRows = [
  {run: 'Baseline', selector: OLD_SELECTOR, source: 'saved plan', result: '7 of 7'},
  {run: 'After the rename', selector: NEW_SELECTOR, source: 'recovered, pending', result: '7 of 7'},
  {run: 'Fresh process', selector: NEW_SELECTOR, source: 'approved_reuse', result: '7 of 7'},
];

// The four stages, shown on the home page and on /how-it-works.
export function HowSections() {
  const narrow = useNarrow();
  return (
    <>
        <section id="how" className="shell stage" aria-labelledby="s1">
          <VStack gap={0}>
            <h2 id="s1">1. A hook is renamed</h2>
            <p>The app still works. The saved test now points at nothing, and Falcon proposes a replacement.</p>
          </VStack>
          <VStack gap={4}>
            <CodeDiff source={{before: DIFF_BEFORE, after: DIFF_AFTER, path: 'components/NewsFeed.tsx'}} viewMode={narrow ? 'unified' : 'split'} collapsible={false} />
            <RunPanel />
          </VStack>
        </section>

        <section className="shell stage" aria-labelledby="s2">
          <VStack gap={0}>
            <h2 id="s2">2. Match, or refuse</h2>
            <p>A match needs <span className="measured">{BENCH.minConfidence}</span> confidence and a <span className="measured">{BENCH.margin}</span> lead. Look-alikes too close to call are refused. Move over the keys.</p>
          </VStack>
          <FigureFrame title="Lookalikes: a distinct key lifts when found, two look-alikes are refused" src="/hairline-lookalikes.html?theme=dark" />
        </section>

        <section className="shell stage" aria-labelledby="s3">
          <VStack gap={0}>
            <h2 id="s3">3. A person decides</h2>
            <p>Nothing is reused until someone approves it. Until then the run is PARTIAL and exits 1.</p>
          </VStack>
          <ApprovalCard />
        </section>

        <section className="shell stage" aria-labelledby="s4">
          <VStack gap={0}>
            <h2 id="s4">4. The next run reuses it</h2>
            <p>A fresh process uses the approved selector. No new search.</p>
          </VStack>
          <Card padding={0}>
            <Table
              idKey="run"
              data={reuseRows}
              columns={narrow ? [
                {key: 'run', header: 'Run', renderCell: (r: typeof reuseRows[number]) => <VStack gap={1}><Text>{r.run}</Text><span className="mono">{r.selector}</span></VStack>},
                {key: 'source', header: 'Source', renderCell: (r: typeof reuseRows[number]) => <Token label={r.source} size="sm" color={r.source === 'approved_reuse' ? 'green' : r.source === 'saved plan' ? 'default' : 'blue'} />},
              ] : [
                {key: 'run', header: 'Run'},
                {key: 'selector', header: 'Selector used', renderCell: (r: typeof reuseRows[number]) => <span className="mono">{r.selector}</span>},
                {key: 'source', header: 'Source', renderCell: (r: typeof reuseRows[number]) => <Token label={r.source} size="sm" color={r.source === 'approved_reuse' ? 'green' : r.source === 'saved plan' ? 'default' : 'blue'} />},
                {key: 'result', header: 'Steps passed', align: 'end'},
              ]}
            />
          </Card>
        </section>
    </>
  );
}

export default function HowItWorks() {
  return (
    <div className="page">
      <main>
        <div className="shell intro-head"><h1>How it works</h1></div>
        <HowSections />
      </main>
      <Footer />
    </div>
  );
}
