import {useState} from 'react';
import {useMediaQuery} from '@astryxdesign/core/hooks';
import {Layout, LayoutHeader, LayoutContent, LayoutPanel, VStack, HStack, StackItem, Card, Section} from '@astryxdesign/core/Layout';
import {Text, Heading} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Badge} from '@astryxdesign/core/Badge';
import {Token} from '@astryxdesign/core/Token';
import {Link} from '@astryxdesign/core/Link';
import {TabList, Tab} from '@astryxdesign/core/TabList';
import {Table} from '@astryxdesign/core/Table';
import {MetadataList, MetadataListItem} from '@astryxdesign/core/MetadataList';
import {CodeDiff} from '@astryxdesign/core/CodeDiff';
import {Divider} from '@astryxdesign/core/Divider';
import DemoRequest from './DemoRequest';
import {DIFF_AFTER, DIFF_BEFORE, EVIDENCE, NEW_SELECTOR, OLD_SELECTOR, STEPS} from './data';

type Stage = 'pending' | 'approved' | 'reused' | 'rejected';

const stageBadge: Record<Stage, {variant: 'warning' | 'success' | 'info' | 'error'; label: string}> = {
  pending: {variant: 'warning', label: 'Pending review'},
  approved: {variant: 'info', label: 'Approved, not yet reused'},
  reused: {variant: 'success', label: 'Reused by a fresh run'},
  rejected: {variant: 'error', label: 'Rejected'},
};

function Trail({stage}: {stage: Stage}) {
  const rows = [{code: 'proposed', who: 'Falcon', note: 'Replacement found from recorded evidence', tone: 'cool'}];
  if (stage === 'approved' || stage === 'reused') rows.push({code: 'approved', who: 'You', note: 'Trusted for step 1 only', tone: 'person'});
  if (stage === 'reused') rows.push({code: 'approved_reuse', who: 'Falcon, new process', note: 'Used the approved selector, no new search', tone: 'cool'});
  if (stage === 'rejected') rows.push({code: 'rejected', who: 'You', note: 'Not reused; the step fails until fixed', tone: 'person'});
  return (
    <VStack gap={4}>
      <Heading level={2}>Decision trail</Heading>
      {rows.map((r) => (
        <VStack key={r.code} gap={0.5}>
          <span className="measured">{r.code}</span>
          <Text type="label"><span className={r.tone === 'person' ? 'person' : undefined}>{r.who}</span></Text>
          <Text type="supporting" color="secondary">{r.note}</Text>
        </VStack>
      ))}
    </VStack>
  );
}

function RecoveryRun({stage, setStage, step, setStep}: {stage: Stage; setStage: (s: Stage) => void; step: number; setStep: (n: number) => void}) {
  const stepRows = STEPS.map((name, i) => ({n: i + 1, name}));
  return (
    <VStack gap={4}>
      <Card padding={0}>
        <Table
          density="compact"
          hasHover
          idKey="n"
          data={stepRows}
          columns={[
            {key: 'n', header: 'Step', width: {type: 'pixel', value: 64}, renderCell: (r: {n: number}) => <span className="mono">{String(r.n).padStart(2, '0')}</span>},
            {key: 'name', header: 'Action', renderCell: (r: {n: number; name: string}) => (
              <Link href={`#step-${r.n}`} onClick={(e) => { e.preventDefault(); setStep(r.n); }}>{r.name}</Link>
            )},
            {key: 'state', header: 'Result', align: 'end', renderCell: (r: {n: number}) => r.n === 1
              ? <Token size="sm" color={stage === 'rejected' ? 'red' : stage === 'reused' ? 'green' : 'blue'} label={stage === 'reused' ? 'approved_reuse' : stage === 'rejected' ? 'rejected' : 'healed'} />
              : <Badge variant="success" label="passed" />},
          ]}
        />
      </Card>

      {step === 1 ? (
        <Card padding={0}>
          <VStack gap={0}>
            <HStack gap={3} padding={4} vAlign="center" wrap="wrap">
              <StackItem size="fill"><Heading level={2}>Step 1: {STEPS[0]}</Heading></StackItem>
              <Badge {...stageBadge[stage]} data-testid="stage-badge" />
            </HStack>
            <Divider />
            <VStack gap={4} padding={4}>
              <MetadataList label={{position: 'start', width: 140}}>
                <MetadataListItem label="Saved selector"><span className="mono">{OLD_SELECTOR}</span></MetadataListItem>
                <MetadataListItem label="Attempts">{stage === 'reused' ? 'None needed; approved selector used' : '3 failed, then recovery'}</MetadataListItem>
                <MetadataListItem label="Replacement"><span className="measured">{NEW_SELECTOR}</span></MetadataListItem>
                <MetadataListItem label="Rule">Confidence 0.85 or more, 0.15 ahead of the runner-up</MetadataListItem>
              </MetadataList>
              <CodeDiff source={{before: DIFF_BEFORE, after: DIFF_AFTER, path: 'components/NewsFeed.tsx'}} viewMode="unified" collapsible={{defaultIsOpen: false}} />
              <Table
                density="compact"
                idKey="k"
                data={EVIDENCE.map(([k, v, s]) => ({k, v, s}))}
                columns={[
                  {key: 'k', header: 'Evidence'},
                  {key: 'v', header: 'Value', renderCell: (r: {v: string}) => <span className="mono">{r.v}</span>},
                  {key: 's', header: 'Since last run', align: 'end', renderCell: (r: {s: string}) => <Badge variant={r.s === 'kept' ? 'success' : 'warning'} label={r.s} />},
                ]}
              />
            </VStack>
            <Divider />
            <HStack gap={3} padding={4} vAlign="center" wrap="wrap">
              {stage === 'pending' && <>
                <Button label="Approve replacement" variant="primary" onClick={() => setStage('approved')} />
                <Button label="Reject" variant="secondary" onClick={() => setStage('rejected')} />
                <Text type="supporting" color="secondary">Recorded with your name and the time</Text>
              </>}
              {stage === 'approved' && <>
                <Button label="Run the journey again" variant="primary" onClick={() => setStage('reused')} />
                <Text type="supporting" color="secondary">A fresh Falcon process will run the same plan</Text>
              </>}
              {(stage === 'reused' || stage === 'rejected') && <Button label="Replay from the start" variant="secondary" onClick={() => setStage('pending')} />}
            </HStack>
          </VStack>
        </Card>
      ) : (
        <Section padding={4}>
          <VStack gap={2}>
            <Heading level={2}>Step {step}: {STEPS[step - 1]}</Heading>
            <Text color="secondary">Passed with its saved selector. This step needed no recovery.</Text>
            <HStack><Button label="Open step 1" variant="secondary" onClick={() => setStep(1)} /></HStack>
          </VStack>
        </Section>
      )}
    </VStack>
  );
}

function RefusalRun() {
  return (
    <Card padding={0}>
      <VStack gap={0}>
        <HStack gap={3} padding={4} vAlign="center" wrap="wrap">
          <StackItem size="fill"><Heading level={2}>A structural change with no stable hook</Heading></StackItem>
          <Token label="insufficient_identity_evidence" size="sm" />
        </HStack>
        <Divider />
        <VStack gap={4} padding={4}>
          <Text color="secondary">In a separate copy of the app the control had no id and no test hook. Nothing could prove the new element was the same control, so Falcon stopped before scoring any candidate.</Text>
          <MetadataList label={{position: 'start', width: 160}}>
            <MetadataListItem label="Candidates scored">None</MetadataListItem>
            <MetadataListItem label="Click performed">No</MetadataListItem>
            <MetadataListItem label="Proposal created">No</MetadataListItem>
            <MetadataListItem label="Step result"><Badge variant="error" label="Failed, reported honestly" /></MetadataListItem>
          </MetadataList>
        </VStack>
      </VStack>
    </Card>
  );
}

export default function Demo() {
  const [run, setRun] = useState('recovery');
  const [stage, setStage] = useState<Stage>('pending');
  const [step, setStep] = useState(1);
  const isNarrow = useMediaQuery('(max-width: 1024px)', true);
  const set = (s: Stage) => { setStage(s); setStep(1); };

  const header = (
    <LayoutHeader hasDivider padding={4} paddingBlockEnd={0}>
      <VStack gap={3}>
        <HStack gap={4} vAlign="start" wrap="wrap">
          <StackItem size="fill">
            <VStack gap={1}>
              <HStack gap={4} wrap="wrap">
                <Link href="/" color="secondary">Back to Falcon</Link>
                <Link href="#request" color="secondary">Request a demo</Link>
              </HStack>
              <Heading level={1}>Demo run on ai-agency /news</Heading>
              <HStack gap={2} vAlign="center" wrap="wrap">
                <Badge variant="success" label="7 of 7 passed" />
                <Badge variant="info" label="1 healed" />
                <Badge {...stageBadge[stage]} />
                <Text type="supporting" color="secondary">No AI provider. Recovery from local evidence.</Text>
              </HStack>
            </VStack>
          </StackItem>
        </HStack>
        <TabList value={run} onChange={setRun} role="tablist">
          <Tab value="recovery" label="Recovery run" />
          <Tab value="refusal" label="Refusal run" />
        </TabList>
      </VStack>
    </LayoutHeader>
  );

  return (
    <div className="page app">
      <Layout
        height="auto"
        contentWidth={1240}
        header={header}
        content={
          <LayoutContent role="main" padding={4} isScrollable={false}>
            <VStack gap={4}>
              <Text type="supporting" color="secondary">Recorded run, replayed for this prototype. Selectors, steps and reason codes come from Falcon's customer demo; the buttons simulate the real dashboard.</Text>
              {run === 'recovery'
                ? <RecoveryRun stage={stage} setStage={set} step={step} setStep={setStep} />
                : <RefusalRun />}
              {isNarrow && run === 'recovery' && <Section padding={4}><Trail stage={stage} /></Section>}
              <DemoRequest />
            </VStack>
          </LayoutContent>
        }
        end={!isNarrow && run === 'recovery' ? <LayoutPanel width={300} padding={4} role="complementary"><Trail stage={stage} /></LayoutPanel> : undefined}
      />
    </div>
  );
}
