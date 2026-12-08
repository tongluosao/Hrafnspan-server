import { IconChevron } from '../components/icons';
import { PageHeader, StatusChip } from '../components/ui';
import { visibleSettingsGroups } from '../lib/nav';
import { routeHref } from '../lib/router';
import type { ConsoleSession } from '../lib/session';

export default function PreferencesPage({ session }: { session: ConsoleSession }) {
  const groups = visibleSettingsGroups(session.role);

  return (
    <div className="max-w-3xl">
      <PageHeader title="设置" />
      <div className="space-y-6">
        {groups.map((group) => (
          <section key={group.title} aria-label={group.title}>
            <h2 className="mb-2 px-1 text-sm font-semibold text-white/70">{group.title}</h2>
            <ul className="divide-y divide-white/8 rounded-2xl border border-white/10 bg-white/[0.03]">
              {group.items.map((item) => (
                <li key={item.key}>
                  <a
                    href={routeHref(item.key)}
                    className="group flex min-h-16 items-center gap-3 rounded-xl px-4 py-3 transition hover:bg-white/[0.05] focus-visible:outline-2 focus-visible:outline-indigo-400 sm:px-5"
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block text-base font-medium text-white">{item.label}</span>
                      <span className="block text-sm text-white/60">{item.description}</span>
                    </span>
                    {item.key === 'security' && session.emailVerified === false ? (
                      <StatusChip tone="warning">邮箱待验证</StatusChip>
                    ) : null}
                    <IconChevron size={16} className="shrink-0 text-white/45 group-hover:text-white/80" />
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
