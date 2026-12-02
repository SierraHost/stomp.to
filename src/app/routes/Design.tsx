import { AppearanceCard } from "../components/AppearanceCard";
import { PreviewLayout } from "../components/PreviewLayout";
import { SectionHeader } from "../components/ui";
import type { SectionProps } from "../Workspace";

/** The Design section: how the page looks, with the live preview beside it on desktop. */
export function Design({ page, mutate, version }: SectionProps) {
  return (
    <PreviewLayout handle={page.handle} version={version}>
      <SectionHeader title="Design" description="How your page looks. Every change shows in the preview." />
      <AppearanceCard page={page} mutate={mutate} />
    </PreviewLayout>
  );
}
