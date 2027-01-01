import {Section, VStack, HStack, StackItem} from '@astryxdesign/core/Layout';
import {Text} from '@astryxdesign/core/Text';
import {MetadataList, MetadataListItem} from '@astryxdesign/core/MetadataList';
import {CodeBlock} from '@astryxdesign/core/CodeBlock';
import {QUICKSTART, VERSION} from './data';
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
              <MetadataListItem label="Release">
                <a href={`https://www.npmjs.com/package/falcon-automation/v/${VERSION}`}>{`v${VERSION} on npm`}</a>
                {' · '}
                <a href={`https://github.com/eddieir/Falcon-Automation/releases/tag/v${VERSION}`}>release notes</a>
              </MetadataListItem>
              <MetadataListItem label="Runtime">Node 22 or newer</MetadataListItem>
              <MetadataListItem label="Playwright">1.65 or 1.66</MetadataListItem>
              <MetadataListItem label="Browsers">Chromium; Firefox and WebKit smoke-tested</MetadataListItem>
            </MetadataList>
          </VStack>
          <VStack gap={4}>
            {/* No React here, so install.js wires the CodeBlock's own copy button. */}
            <CodeBlock code={QUICKSTART} language="bash" hasLanguageLabel={false} />
            <p>
              Already have a Playwright suite? The <a href="https://github.com/eddieir/Falcon-Automation/blob/main/docs/npm/README.md#observe-an-existing-playwright-suite">observe-only reporter</a> records
              failures without changing your results. To gate a release, see <a href="https://github.com/eddieir/Falcon-Automation/blob/main/docs/release/strict-verification.md">strict verification</a>.
            </p>
            <Section variant="muted" padding={4}>
              <HStack gap={4} vAlign="center" wrap="wrap">
                <StackItem size="fill">
                  <VStack gap={1}>
                    <Text type="label">Bring one flaky suite</Text>
                    <Text type="supporting" color="secondary">We run Falcon on it with you.</Text>
                  </VStack>
                </StackItem>
                <Button label="Request a demo" variant="secondary" size="lg" href="/request-demo" />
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
