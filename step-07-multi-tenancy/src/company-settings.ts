// Per-company settings: stored in Neon (company_settings, under the
// same row-level security as the sales tables) and cached in Workers
// KV under tenantKey(ctx, "settings") = "org:<orgId>:settings".
//
// The cache payload repeats the orgId inside the value, and a hit is
// only served when it matches the caller's company: even a mis-keyed
// or poisoned cache entry can never hand one company another's
// settings. Updating clears the cache entry; the next read refills it
// from Neon, the source of truth.

import { forTenant } from "./db.ts";
import type { Row, SalesDb } from "./questions.ts";
import { requireAdmin, TenantError, tenantKey } from "./tenant.ts";
import type { TenantContext } from "./tenant.ts";

export interface CompanySettings {
	currency: string;
	fiscalYearStartMonth: number;
	salesThreshold: number;
}

export const DEFAULT_SETTINGS: CompanySettings = {
	currency: "USD",
	fiscalYearStartMonth: 1,
	// 0 means "no threshold set"; later steps decide what crossing it does.
	salesThreshold: 0,
};

/** The slice of KV this module needs, so tests can pass a fake. */
export interface SettingsCache {
	get(key: string): Promise<string | null>;
	put(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
}

export class DatabaseNotConnected extends TenantError {
	constructor(bindingName: string) {
		super(
			503,
			"database_not_connected",
			`The sales database is not connected yet for this company (Hyperdrive binding ${bindingName} is not configured), so settings cannot be read or saved. No answer was invented.`,
		);
	}
}

function settingsFromRow(row: Row | undefined): CompanySettings {
	if (!row) {
		return { ...DEFAULT_SETTINGS };
	}
	return {
		currency: String(row.currency ?? DEFAULT_SETTINGS.currency),
		fiscalYearStartMonth: Number(
			row.fiscal_year_start_month ?? DEFAULT_SETTINGS.fiscalYearStartMonth,
		),
		salesThreshold: Number(row.sales_threshold ?? DEFAULT_SETTINGS.salesThreshold),
	};
}

function parseCached(raw: string | null, orgId: string): CompanySettings | null {
	if (!raw) {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as { orgId?: unknown; settings?: Partial<CompanySettings> };
		if (parsed.orgId !== orgId || typeof parsed.settings !== "object" || !parsed.settings) {
			return null;
		}
		const { currency, fiscalYearStartMonth, salesThreshold } = parsed.settings;
		if (
			typeof currency !== "string" ||
			typeof fiscalYearStartMonth !== "number" ||
			typeof salesThreshold !== "number"
		) {
			return null;
		}
		return { currency, fiscalYearStartMonth, salesThreshold };
	} catch {
		return null;
	}
}

export async function getCompanySettings(
	ctx: TenantContext,
	salesDb: SalesDb | null,
	cache: SettingsCache,
	bindingName: string,
): Promise<{ settings: CompanySettings; source: "cache" | "database" | "defaults" }> {
	const key = tenantKey(ctx, "settings");
	const cached = parseCached(await cache.get(key), ctx.orgId);
	if (cached) {
		return { settings: cached, source: "cache" };
	}
	if (!salesDb) {
		throw new DatabaseNotConnected(bindingName);
	}
	// org_id is filtered here and row-level security enforces it again
	// in the database (the router sets app.tenant_id per transaction).
	const rows = await forTenant(ctx, salesDb, (tx) =>
		tx.query(
			`SELECT currency, fiscal_year_start_month,
		        sales_threshold::float8 AS sales_threshold
		 FROM company_settings WHERE org_id = $1`,
			[ctx.orgId],
		),
	);
	const settings = settingsFromRow(rows[0]);
	await cache.put(key, JSON.stringify({ orgId: ctx.orgId, settings }));
	return { settings, source: rows[0] ? "database" : "defaults" };
}

export interface SettingsPatch {
	currency?: string;
	fiscalYearStartMonth?: number;
	salesThreshold?: number;
}

export async function updateCompanySettings(
	ctx: TenantContext,
	salesDb: SalesDb | null,
	cache: SettingsCache,
	bindingName: string,
	patch: SettingsPatch,
): Promise<CompanySettings> {
	requireAdmin(ctx, "change company settings");
	if (
		patch.currency === undefined &&
		patch.fiscalYearStartMonth === undefined &&
		patch.salesThreshold === undefined
	) {
		throw new TenantError(
			400,
			"empty_patch",
			"Nothing to update: pass currency, fiscal_year_start_month or sales_threshold.",
		);
	}
	if (!salesDb) {
		throw new DatabaseNotConnected(bindingName);
	}
	const current = (await getCompanySettings(ctx, salesDb, cache, bindingName)).settings;
	const next: CompanySettings = {
		currency: patch.currency ?? current.currency,
		fiscalYearStartMonth: patch.fiscalYearStartMonth ?? current.fiscalYearStartMonth,
		salesThreshold: patch.salesThreshold ?? current.salesThreshold,
	};
	const rows = await forTenant(ctx, salesDb, (tx) =>
		tx.query(
			`INSERT INTO company_settings
		   (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at)
		 VALUES ($1, $2, $3, $4, now())
		 ON CONFLICT (org_id) DO UPDATE SET
		   currency = EXCLUDED.currency,
		   fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
		   sales_threshold = EXCLUDED.sales_threshold,
		   updated_at = now()
		 RETURNING currency, fiscal_year_start_month,
		           sales_threshold::float8 AS sales_threshold`,
			[ctx.orgId, next.currency, next.fiscalYearStartMonth, next.salesThreshold],
		),
	);
	// Clear, don't rewrite: the next read refills from Neon, so the
	// cache can never disagree with the source of truth after a write.
	await cache.delete(tenantKey(ctx, "settings"));
	return settingsFromRow(
		rows[0] ?? {
			...next,
			fiscal_year_start_month: next.fiscalYearStartMonth,
			sales_threshold: next.salesThreshold,
		},
	);
}
