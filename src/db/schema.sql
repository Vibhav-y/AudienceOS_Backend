-- AudienceOS schema
-- Run this in the Supabase SQL editor (or `psql $DATABASE_URL -f schema.sql`).
-- Idempotent: safe to re-run during development.

-- ─── customers ──────────────────────────────────────────────────────
-- total_spent / last_order_date are DERIVED columns, maintained by a
-- trigger on orders. We deliberately do NOT seed preferred_channel:
-- the agent must REASON about the channel from behaviour, not read a column.
create table if not exists customers (
  id              bigint generated always as identity primary key,
  name            text        not null,
  email           text        not null unique,
  phone           text        not null,
  age             int         not null,
  city            text        not null,
  state           text,
  country         text,
  address         text,
  total_spent     numeric(12,2) not null default 0,
  last_order_date timestamptz,
  created_at      timestamptz not null default now()
);
alter table customers add column if not exists state text;
alter table customers add column if not exists country text;
alter table customers add column if not exists address text;

-- ─── orders ─────────────────────────────────────────────────────────
-- attributed_communication_id closes the brief's "order came because of
-- this communication" loop. Set when a CLICKED/PURCHASED callback lands.
create table if not exists orders (
  id                          bigint generated always as identity primary key,
  customer_id                 bigint not null references customers(id) on delete cascade,
  amount                      numeric(12,2) not null,
  category                    text   not null,
  order_date                  timestamptz not null default now(),
  attributed_communication_id bigint,
  -- caller-supplied id from the source system; makes order ingestion
  -- idempotent (re-POSTing the same export is a no-op)
  external_id                 text
);
alter table orders add column if not exists external_id text;
create unique index if not exists idx_orders_external_id
  on orders(external_id) where external_id is not null;

-- ─── segments ───────────────────────────────────────────────────────
-- filter_dsl is the validated JSON the agent produces; never raw SQL.
create table if not exists segments (
  id             bigint generated always as identity primary key,
  name           text  not null,
  filter_dsl     jsonb not null,
  audience_count int   not null default 0,
  created_at     timestamptz not null default now()
);

-- ─── campaigns ──────────────────────────────────────────────────────
create table if not exists campaigns (
  id         bigint generated always as identity primary key,
  name       text not null,
  goal_text  text,
  segment_id bigint references segments(id),
  channel    text not null,
  message    text not null,
  status     text not null default 'draft'
             check (status in ('draft','approved','launched','done')),
  created_at timestamptz not null default now()
);

-- ─── communications ─────────────────────────────────────────────────
-- One row per (campaign, customer). `status` is a PROJECTION derived from
-- communication_events by the receipt state machine — not a raw write target.
create table if not exists communications (
  id            bigint generated always as identity primary key,
  campaign_id   bigint not null references campaigns(id) on delete cascade,
  customer_id   bigint not null references customers(id) on delete cascade,
  channel       text   not null,
  message       text   not null,
  status        text   not null default 'queued'
                check (status in ('queued','sent','delivered','failed',
                                  'opened','read','clicked','converted')),
  last_event_at timestamptz,
  created_at    timestamptz not null default now()
);

-- now that communications exists, wire the FK from orders
do $$ begin
  alter table orders
    add constraint orders_attributed_comm_fk
    foreign key (attributed_communication_id)
    references communications(id) on delete set null;
exception when duplicate_object then null; end $$;

-- ─── communication_events ───────────────────────────────────────────
-- Source of truth for engagement. idempotency_key makes duplicate
-- provider callbacks no-ops; event_timestamp lets us reject stale /
-- out-of-order updates in the state machine.
create table if not exists communication_events (
  id               bigint generated always as identity primary key,
  communication_id bigint not null references communications(id) on delete cascade,
  event_type       text   not null
                   check (event_type in ('sent','delivered','failed',
                                         'opened','read','clicked','converted')),
  event_timestamp  timestamptz not null,
  idempotency_key  text   not null unique,
  received_at      timestamptz not null default now()
);

-- ─── receipt_anomalies ──────────────────────────────────────────────
-- Pipeline observability: how much webhook chaos the receipt state machine
-- absorbed per campaign. `duplicates` = callbacks dropped by the idempotency
-- key; `out_of_order` = late/stale events that arrived after a higher-ranked
-- status and were correctly NOT allowed to downgrade it.
create table if not exists receipt_anomalies (
  campaign_id  bigint primary key references campaigns(id) on delete cascade,
  duplicates   int not null default 0,
  out_of_order int not null default 0
);

-- ─── indexes ────────────────────────────────────────────────────────
create index if not exists idx_customers_spend   on customers(total_spent);
create index if not exists idx_customers_recency on customers(last_order_date);
create index if not exists idx_customers_state   on customers(state);
create index if not exists idx_customers_country on customers(country);
create index if not exists idx_orders_customer   on orders(customer_id);
create index if not exists idx_comm_campaign      on communications(campaign_id);
create index if not exists idx_comm_customer      on communications(customer_id);
create index if not exists idx_events_comm        on communication_events(communication_id);

-- ─── derived-column maintenance ─────────────────────────────────────
create or replace function refresh_customer_rollup(p_customer_id bigint)
returns void language sql as $$
  update customers c set
    total_spent     = coalesce((select sum(amount)     from orders o where o.customer_id = c.id), 0),
    last_order_date =          (select max(order_date) from orders o where o.customer_id = c.id)
  where c.id = p_customer_id;
$$;

create or replace function orders_rollup_trigger()
returns trigger language plpgsql as $$
begin
  perform refresh_customer_rollup(coalesce(new.customer_id, old.customer_id));
  return null;
end $$;

drop trigger if exists trg_orders_rollup on orders;
create trigger trg_orders_rollup
  after insert or update or delete on orders
  for each row execute function orders_rollup_trigger();

-- ─── chat (conversational agent history) ───────────────────────────
create table if not exists chat_sessions (
  id          bigint generated always as identity primary key,
  title       text not null default 'New chat',
  -- the most recent audience filter resolved via find_customers, so a
  -- follow-up "send to them" targets exactly what was shown.
  last_filter jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
alter table chat_sessions add column if not exists last_filter jsonb;
-- The draft campaign currently being shaped in this chat. A new proposal
-- UPDATES this draft (so editing a campaign mid-conversation doesn't spawn
-- duplicates); it's cleared once the draft is launched.
alter table chat_sessions add column if not exists draft_campaign_id bigint
  references campaigns(id) on delete set null;

-- One row per turn. `role` is user|assistant. `content` is the display text.
-- `data` holds structured UI artifacts the assistant produced this turn
-- (proposals, customer tables, analytics) and the tool-call trace.
create table if not exists chat_messages (
  id         bigint generated always as identity primary key,
  session_id bigint not null references chat_sessions(id) on delete cascade,
  role       text not null check (role in ('user','assistant')),
  content    text not null default '',
  data       jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_chat_messages_session on chat_messages(session_id, created_at);

-- ─── communication status ordering ─────────────────────────────────
-- Monotonic rank so the receipt state machine only ever advances status
-- (never downgrades on a late/out-of-order callback). `failed` ranks just
-- above `sent`: a delivery failure supersedes "sent" but a message that was
-- already delivered/opened won't be pulled back to failed.
create or replace function comm_status_rank(s text) returns int
language sql immutable as $$
  select case s
    when 'queued'    then 0
    when 'sent'      then 1
    when 'failed'    then 2
    when 'delivered' then 3
    when 'opened'    then 4
    when 'read'      then 5
    when 'clicked'   then 6
    when 'converted' then 7
    else -1 end
$$;

-- ─── app settings ───────────────────────────────────────────────────
-- Single-row table holding the marketer-configurable thresholds that
-- define audience segments in plain language. The agent reads these so
-- "dormant", "high-value", and "loyal" mean the marketer's numbers, not
-- hardcoded guesses. id is pinned to 1 so there is always exactly one row.
create table if not exists app_settings (
  id                bigint primary key default 1,
  dormant_days      int     not null default 90,
  high_value_spend  numeric(12,2) not null default 20000,
  loyal_order_count int     not null default 5,
  updated_at        timestamptz not null default now(),
  constraint app_settings_singleton check (id = 1)
);
insert into app_settings (id) values (1) on conflict (id) do nothing;

-- Coupon codes the marketer maintains; the chat agent may only offer these.
-- (Also auto-created lazily by src/coupons/store.ts for existing deployments.)
create table if not exists coupons (
  id serial primary key,
  code text not null unique,
  kind text not null default 'percent' check (kind in ('percent','flat')),
  value numeric not null check (value > 0),
  description text,
  created_at timestamptz not null default now()
);
