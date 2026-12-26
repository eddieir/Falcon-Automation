import {Section, VStack, HStack, StackItem} from '@astryxdesign/core/Layout';
import {Text} from '@astryxdesign/core/Text';
import {MetadataList, MetadataListItem} from '@astryxdesign/core/MetadataList';
import {CodeBlock} from '@astryxdesign/core/CodeBlock';
import {QUICKSTART} from './data';
import Footer from './Footer';
import {Button} from '@astryxdesign/core/Button';

// The section, shown on the home page (h2) and on /install (h1).
export function InstallSection({heading: Heading = 'h2'}: {heading?: 'h1' | 'h2'}) {
  return (
        <section id="install" className="shell stage" aria-labelledby="s6">
          <VStack gap={4}>
            <Heading id="s6">Try it on staging</Heading>
            <p>Staging or fixtures only. Never production.</p>
            <MetadataList label={{position: 'start', width: 140}}>
              <MetadataListItem label="Runtime">Node 22 or newer</MetadataListItem>
              <MetadataListItem label="Browsers">Chromium; Firefox and WebKit smoke-tested</MetadataListItem>
            </MetadataList>
          </VStack>
          <VStack gap={4}>
            {/* No React here, so install.js wires the CodeBlock's own copy button. */}
            <CodeBlock code={QUICKSTART} language="bash" hasLanguageLabel={false} />
            <Section variant="muted" padding={4}>
              <HStack gap={4} vAlign="center" wrap="wrap">
                <StackItem size="fill">
                  <VStack gap={1}>
                    <Text type="label">Bring one flaky suite</Text>
                    <Text type="supporting" color="secondary">We run Falcon on it with you.</Text>
                  </VStack>
                </StackItem>
                <Button label="Request a demo" variant="secondary" size="lg" href="/demo#request" />
              </HStack>
            </Section>
          </VStack>
        </section>
  );
}

export default function Install() {
  return (
    <div className="page">
      <main>
        <InstallSection heading="h1" />
      </main>
      <Footer />
    </div>
  );
}
