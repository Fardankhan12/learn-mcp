create table "tenants" ("orgId" text not null primary key references "organization" ("id") on delete cascade, "tier" text not null default 'shared' check ("tier" in ('shared', 'dedicated')), "databaseBindingName" text not null default 'HYPERDRIVE_SHARED', "createdAt" date not null, "updatedAt" date not null);
create index "tenants_tier_idx" on "tenants" ("tier");
