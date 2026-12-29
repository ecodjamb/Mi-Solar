-- Preserve historical samples with no site as unknown; never assign them retroactively.
alter table public.esp1_voltronic_samples
  add column installation text check (installation in ('arrayan','puerto-montt'));
create index esp1_voltronic_installation_time
  on public.esp1_voltronic_samples (installation, sampled_at desc) where installation is not null;
