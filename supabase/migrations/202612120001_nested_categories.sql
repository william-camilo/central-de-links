-- Add an optional parent to thematic categories; existing rows remain root categories.
alter table public.categories
  add column if not exists parent_id uuid null references public.categories(id) on delete restrict;

create index if not exists categories_parent_id_idx on public.categories(parent_id);
