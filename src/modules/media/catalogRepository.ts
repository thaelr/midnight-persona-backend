import { config } from '../../config.js';
import { sql } from '../../db.js';
import { normalizeNonNegativeInteger } from '../../numeric.js';
import type { MediaContext, MediaOfferStats } from '../../mediaCommerceTypes.js';
import { asJsonValue, parseJsonArray, parseJsonObject } from '../../mediaCommerceRepository/shared.js';
import type { CatalogRow, LoadMediaContextInput, LoadOfferStatsInput, MediaCatalogPhoto, QueryClient } from '../../mediaCommerceRepository/shared.js';
import { MediaRepositoryContractError } from '../../mediaCommerceRepository/errors.js';

const webSceneStartPaths = new Map([
  ['432c8daa-25d0-49dc-8648-5ffb294b41c3','Vivian_fast_scenestart.webp'],
  ['376f9970-5e99-4338-bd5e-1189c0ad856c','vivian_roleplay_scenestart.webp'],
  ['021c2a53-14d0-4fdd-a068-17febd6e8c61','Yuffie_fast_scenestart.webp'],
  ['8c612522-2d2a-4d5c-bd06-88d4036a256c','Yuffie_roleplay_scenestart.webp'],
  ['8766c729-654b-4372-8a71-82af806405e3','Eva_fast_scenestart.webp'],
  ['f1f1067a-42a6-419f-a6a7-cfbedcca5152','Eva_roleplay_scenestart.webp'],
  ['2dc204a5-ba87-45fb-b1d8-61336d34705b','Nicole_fast_scenestart.webp'],
  ['9eba4541-b895-44b4-8eed-4c333d0aaec6','Nicole_roleplay_scenestart.webp'],
]);

export class MediaCatalogRepository {
  constructor(private readonly query: QueryClient) {}

  private buildCatalogRow(
    value: unknown,
  ): (CatalogRow & { photo_url: string | null }) | null {
    const entry = parseJsonObject(value);
    if (!entry) {
      return null;
    }

    return this.hydrateCatalogRow({
      uuid: typeof entry.uuid === "string" ? entry.uuid : null,
      bucket_name: typeof entry.bucket_name === "string" ? entry.bucket_name : null,
      storage_path: typeof entry.storage_path === "string" ? entry.storage_path : null,
      sort_order: normalizeNonNegativeInteger(entry.sort_order) ?? 0,
      first_unlocked_at:
        typeof entry.first_unlocked_at === "string"
          ? entry.first_unlocked_at
          : null,
    });
  }

  private resolveBucketName(bucketName: string | null): string {
    const normalized = bucketName?.trim().toLowerCase() ?? "";
    if (!normalized) {
      return config.MEDIA_DEFAULT_BUCKET_NAME;
    }

    return config.MEDIA_BUCKET_ALIAS_MAP_JSON[normalized]
      ?? bucketName?.trim()
      ?? config.MEDIA_DEFAULT_BUCKET_NAME;
  }

  private buildMediaAssetUrl(
    bucketName: string | null,
    storagePath: string | null,
  ): string | null {
    const path = storagePath?.trim().replace(/^\/+/u, "") ?? "";
    if (!path) {
      return null;
    }

    return `${config.MEDIA_STORAGE_BASE_URL.replace(/\/+$/u, "")}/storage/v1/object/public/${this.resolveBucketName(bucketName)}/${path}`;
  }

  resolveWebPhotoUrl(uuid: string, url: string | null, source: string, actionKind: string | null): string | null {
    const path = source === 'web' && actionKind === 'scene_start' ? webSceneStartPaths.get(uuid.toLowerCase()) : undefined;
    return path ? this.buildMediaAssetUrl('scenestarts', path) : url;
  }

  private hydrateCatalogRow<T extends CatalogRow>(row: T): T & { photo_url: string | null } {
    return {
      ...row,
      photo_url: this.buildMediaAssetUrl(row.bucket_name, row.storage_path),
    };
  }

  async loadOfferStats(input: LoadOfferStatsInput): Promise<MediaOfferStats> {
    const rows = await this.query<MediaOfferStats[]>`
      SELECT *
      FROM public.media_load_offer_stats(
        ${input.chat_id}::bigint,
        ${input.scene_session_id}::text,
        ${input.turn_no}::integer,
        ${input.media_signature}::text,
        ${input.scene_turn_no}::integer,
        ${input.base_price_xtr}::integer,
        ${input.should_offer}::boolean,
        ${config.DAILY_FREE_LIMITS_JSON.photos}::integer
      )
    `;

    const row = rows[0];
    if (!row) {
      throw new MediaRepositoryContractError("media_load_offer_stats");
    }
    return row;
  }

  async loadPhotoByUuid(uuid: string): Promise<MediaCatalogPhoto | null> {
    const rows = await this.query<CatalogRow[]>`
      SELECT
        mc.uuid::text AS uuid,
        mc.bucket_name,
        mc.storage_path,
        NULL::integer AS sort_order
      FROM public.media_catalog mc
      WHERE LOWER(mc.uuid::text) = LOWER(${uuid}::text)
      LIMIT 1
    `;
    const row = rows[0];
    if (!row?.uuid) return null;
    return this.hydrateCatalogRow({ ...row, uuid: row.uuid });
  }

  /** Call only with IDs whose access has already been checked by the caller. */
  async loadPhotosByUuid(uuids: string[]): Promise<Map<string, MediaCatalogPhoto>> {
    if(!uuids.length)return new Map();
    const result=await this.query<CatalogRow[]>`SELECT uuid::text AS uuid,bucket_name,storage_path,NULL::integer AS sort_order
      FROM public.media_catalog WHERE uuid=ANY(${[...new Set(uuids.map(id=>id.toLowerCase()))]}::text[])`;
    return new Map(result.filter(row=>row.uuid).map(row=>[row.uuid!,this.hydrateCatalogRow({...row,uuid:row.uuid!})]));
  }

  async loadMediaContext(input: LoadMediaContextInput): Promise<MediaContext> {
    const rows = await this.query<MediaContext[]>`
      SELECT *
      FROM public.media_load_media_context(
        ${input.chat_id}::bigint,
        ${input.scene_session_id}::text,
        ${input.turn_no}::integer,
        ${input.scene_turn_no}::integer,
        ${input.media_signature}::text,
        ${input.current_uuid}::text,
        ${input.target_message_id}::bigint,
        ${input.base_price_xtr}::integer,
        ${input.action_kind}::text,
        ${input.requested_action}::text,
        ${input.invoice_token}::text,
        ${input.force_deliver_after_payment}::boolean,
        ${input.paid_access_mode}::text,
        ${input.callback_valid}::boolean,
        ${input.panel_text}::text,
        ${sql.json(asJsonValue(input.panel_entities_json ?? []))},
        ${config.DAILY_FREE_LIMITS_JSON.photos}::integer
      )
    `;

    const row = rows[0];
    if (!row) {
      throw new MediaRepositoryContractError("media_load_media_context");
    }

    const unlockedItems = parseJsonArray(row.unlocked_items_json)
      .map((entry) => this.buildCatalogRow(entry))
      .filter((entry): entry is CatalogRow & { photo_url: string | null } => entry != null);
    const nextUnseen = this.buildCatalogRow(row.next_unseen_json);

    return {
      ...row,
      unlocked_items_json: unlockedItems,
      next_unseen_json: nextUnseen,
    };
  }
}
