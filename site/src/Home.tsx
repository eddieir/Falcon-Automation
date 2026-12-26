import {Card, VStack, HStack} from '@astryxdesign/core/Layout';
import {Text} from '@astryxdesign/core/Text';
import {Table} from '@astryxdesign/core/Table';
import {Collapsible, CollapsibleGroup} from '@astryxdesign/core/Collapsible';
import {BENCH} from './data';
import {HowSections} from './HowItWorks';
import {InstallSection} from './Install';
import Footer from './Footer';

const QUESTIONS = [
  ['key', 'Does it need an AI key?', 'No. Recovery uses local evidence. Model providers are optional.'],
  ['wrong', 'Will it click the wrong element?', 'It refuses near ties and weak evidence, and a look-alike that stored evidence contradicts. Nothing is reused without approval. One known gap: a look-alike identical to the original control can still be clicked.'],
  ['approve', 'What does a person approve?', 'One replacement selector for one step, with the evidence it matched, recorded with who and when. AI-inferred fixes also need a reason.'],
  ['retries', 'How is this different from retries?', 'Retries repeat the same selector. Falcon looks for the same control by evidence, or refuses.'],
];

// Hero stays plain elements and loads no React. This section hydrates Astryx only once it
// nears the viewport (see entries/home.js); the SSR markup below renders the same Table/
// Collapsible output, so first paint and no-JS visitors already see it correctly.
export default function Home() {
  const readings = [
    [`${BENCH.moved.num}/${BENCH.moved.den}`, 'fixed, own set'],
    [`${BENCH.external.movedHealed}/${BENCH.external.moved}`, 'fixed, outside apps'],
    [`${BENCH.external.lookalikesAccepted}/${BENCH.external.lookalikes}`, 'look-alikes accepted'],
  ];
  return (
    <div className="page">
      <main>
        <HowSections />

        <section id="numbers" className="shell stage" aria-labelledby="s5">
          <VStack gap={0}>
            <h2 id="s5">Measured two ways</h2>
            <p>Own test set, and three outside apps whose controls lack stable ids.</p>
          </VStack>
          <VStack gap={4}>
            <HStack gap={6} vAlign="end" wrap="wrap">
              {readings.map(([n, label]) => (
                <VStack key={label} gap={1}><span className="reading">{n}</span><Text color="secondary">{label}</Text></VStack>
              ))}
            </HStack>
            <Collapsible value="categories" trigger="Own test set: all eight change types" defaultIsOpen={false}>
              <Card padding={0}>
                <Table
                  density="compact"
                  idKey="cat"
                  data={BENCH.perCategory.map(([cat, , h, r]) => ({cat, h, r}))}
                  columns={[
                    {key: 'cat', header: 'Change'},
                    {key: 'h', header: 'Healed', align: 'end'},
                    {key: 'r', header: 'Refused', align: 'end'},
                  ]}
                />
              </Card>
            </Collapsible>
          </VStack>
        </section>

        <InstallSection />

        <section id="questions" className="shell stage" aria-labelledby="s7">
          <h2 id="s7">Questions</h2>
          <CollapsibleGroup hasDividers>
            {QUESTIONS.map(([key, q, a]) => (
              <Collapsible key={key} value={key} trigger={q} defaultIsOpen={false}>
                <Text>{a}</Text>
              </Collapsible>
            ))}
          </CollapsibleGroup>
        </section>
      </main>
      <Footer />
    </div>
  );
}
