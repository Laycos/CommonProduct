/**
 * Business error contract. `code` is stable API (SemVer); `userMessage` is safe
 * for UI; `details` never contains secrets, tokens or full personal data.
 */
export const PRODUCT_ERROR_CODES = [
  // spec §8
  "UNKNOWN_BARCODE",
  "AMBIGUOUS_BARCODE",
  "PRICE_EXPIRED",
  "PRICEBOOK_NOT_ELIGIBLE",
  "INSUFFICIENT_STOCK",
  "VERSION_CONFLICT",
  "RESERVED_EXPIRED",
  "RETURN_EXCEEDS_SOLD",
  "RECONCILIATION_REQUIRED",
  // complementary
  "INVALID_ARGUMENT",
  "INVALID_BARCODE",
  "BARCODE_CONFLICT",
  "SKU_CONFLICT",
  "NOT_FOUND",
  "FORBIDDEN",
  "CROSS_SCOPE_DENIED",
  "INVALID_TRANSITION",
  "PRODUCT_NOT_SELLABLE",
  "PRODUCT_IN_USE",
  "BUNDLE_CYCLE",
  "PRICE_NOT_FOUND",
  "PRICEBOOK_AMBIGUOUS",
  "PRICEBOOK_OVERLAP",
  "CURRENCY_NOT_SUPPORTED",
  "CURRENCY_MISMATCH",
  "PRECISION_EXCEEDED",
  "UNIT_CONVERSION_INEXACT",
  "DISCOUNT_NOT_AUTHORIZED",
  "QUOTE_DIVERGED",
  "IDEMPOTENCY_KEY_REUSED",
  "RESERVATION_NOT_ACTIVE",
  "CONSUMPTION_ALREADY_LINKED",
  "SERIAL_CONFLICT",
  "LOT_REQUIRED",
  "NEGATIVE_STOCK_FORBIDDEN",
  "NON_AUTHORITATIVE_STORE",
  "SALE_NOT_MODIFIABLE",
  "RETURN_NOT_ALLOWED",
  "TRANSFER_STATE_INVALID",
  "COUNT_STATE_INVALID",
  "PO_STATE_INVALID",
  "OVER_RECEIPT_NOT_ALLOWED",
  "BATCH_TOO_LARGE",
  "PROVIDER_UNAVAILABLE",
  "STORAGE_ERROR",
] as const;

export type ProductErrorCode = (typeof PRODUCT_ERROR_CODES)[number];

const USER_MESSAGES: Partial<Record<ProductErrorCode, string>> = {
  UNKNOWN_BARCODE: "Ce code-barres n'est associé à aucun produit.",
  AMBIGUOUS_BARCODE: "Ce code correspond à plusieurs articles ; choisissez l'article concerné.",
  PRICE_EXPIRED: "Le prix a expiré ; un nouveau devis est nécessaire.",
  PRICEBOOK_NOT_ELIGIBLE: "Cette liste de prix ne s'applique pas à ce contexte.",
  INSUFFICIENT_STOCK: "Stock disponible insuffisant.",
  VERSION_CONFLICT: "Les données ont été modifiées entre-temps ; rechargez et réessayez.",
  RESERVED_EXPIRED: "La réservation a expiré.",
  RETURN_EXCEEDS_SOLD: "La quantité retournée dépasse la quantité vendue non encore retournée.",
  RECONCILIATION_REQUIRED: "Opération à rapprocher manuellement (aucun nouveau paiement ne sera demandé).",
  FORBIDDEN: "Vous n'avez pas l'autorisation d'effectuer cette opération.",
  CROSS_SCOPE_DENIED: "Accès à un autre espace de données refusé.",
  NON_AUTHORITATIVE_STORE: "Ce stockage local/démo ne permet pas de valider une opération réelle.",
  QUOTE_DIVERGED: "Le prix a changé depuis le devis ; confirmez le nouveau montant.",
};

export interface ProductErrorInit {
  message?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
  retryable?: boolean;
}

export class ProductError extends Error {
  readonly code: ProductErrorCode;
  readonly userMessage: string;
  readonly details: Record<string, unknown>;
  readonly retryable: boolean;
  override readonly cause?: unknown;

  constructor(code: ProductErrorCode, init: ProductErrorInit = {}) {
    super(init.message ?? USER_MESSAGES[code] ?? code);
    this.name = "ProductError";
    this.code = code;
    this.userMessage = USER_MESSAGES[code] ?? "Opération refusée.";
    this.details = init.details ?? {};
    this.retryable = init.retryable ?? code === "VERSION_CONFLICT";
    this.cause = init.cause;
  }

  toJSON(): Record<string, unknown> {
    return { name: this.name, code: this.code, message: this.message, details: this.details, retryable: this.retryable };
  }
}

export function isProductError(e: unknown, code?: ProductErrorCode): e is ProductError {
  return e instanceof ProductError && (code === undefined || e.code === code);
}
