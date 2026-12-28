import { z } from 'zod';
import { ADDRESS_LIMITS } from './address';
import { emailSchema, fullNameText, localeSchema, namePart, optionalText, phoneSchema, requiredText, V } from './common';

export const DELIVERY_METHODS = ['COURIER', 'PICKUP_POINT'] as const;
export type DeliveryMethod = (typeof DELIVERY_METHODS)[number];

const orderBase = {
  /** The API defaults it to the signed-in account's email; the checkout form always sends it. */
  customerEmail: emailSchema,
  /** First and last name: required for the payment page and the invoice. */
  recipientName: fullNameText(ADDRESS_LIMITS.recipientName),
  phone: phoneSchema,
  locale: localeSchema.optional(),
  couponCode: optionalText(50),
  /** The unticked-by-default "send me offers" checkbox. */
  marketingConsent: z.boolean().optional(),
};

const courierFields = {
  deliveryMethod: z.literal('COURIER'),
  shippingCity: requiredText(ADDRESS_LIMITS.city),
  shippingStreet: requiredText(ADDRESS_LIMITS.street),
  shippingNumber: requiredText(ADDRESS_LIMITS.number),
  shippingApartment: optionalText(ADDRESS_LIMITS.apartment),
  shippingZip: optionalText(ADDRESS_LIMITS.zip),
};

const pickupFields = {
  deliveryMethod: z.literal('PICKUP_POINT'),
  /** The address comes from the point; any address fields are dropped. */
  pickupPointId: z
    .string({ required_error: V.pickupPointRequired, invalid_type_error: V.pickupPointRequired })
    .trim()
    .min(1, V.pickupPointRequired)
    .max(50, V.tooLong),
};

/** POST /orders body: courier orders need a street address, pickup orders a pickup point. */
export const createOrderSchema = z.discriminatedUnion('deliveryMethod', [
  z.object({ ...orderBase, ...courierFields }),
  z.object({ ...orderBase, ...pickupFields }),
]);
export type CreateOrderPayload = z.output<typeof createOrderSchema>;

/** Client-only: the terms checkbox must be ticked (never sent to the API). */
const acceptTerms = z.literal(true, {
  errorMap: () => ({ message: V.acceptTerms }),
});

/**
 * The checkout form asks for first and last name separately (both required:
 * the payment page and the invoice need them); the API gets them joined as
 * `recipientName`.
 */
const { recipientName: _joined, ...formBase } = orderBase;
const nameFields = {
  firstName: namePart(V.firstName),
  lastName: namePart(V.lastName),
};

/** The checkout form: the order payload (name split in two) plus the terms checkbox. */
export const checkoutSchema = z.discriminatedUnion('deliveryMethod', [
  z.object({ ...formBase, ...nameFields, ...courierFields, acceptTerms }),
  z.object({ ...formBase, ...nameFields, ...pickupFields, acceptTerms }),
]);
export type CheckoutFormInput = z.input<typeof checkoutSchema>;
export type CheckoutForm = z.output<typeof checkoutSchema>;

/** The API payload for a validated checkout form (drops the client-only `acceptTerms`). */
export function toCreateOrderPayload(form: CheckoutForm): CreateOrderPayload {
  const { acceptTerms: _accepted, firstName, lastName, ...payload } = form;
  return { ...payload, recipientName: `${firstName} ${lastName}` } as CreateOrderPayload;
}

/** "Dana Bar Levi" -> first "Dana", last "Bar Levi" (to prefill the two name fields). */
export function splitFullName(name: string | null | undefined): { firstName: string; lastName: string } {
  const parts = (name ?? '').trim().split(/\s+/).filter(Boolean);
  return { firstName: parts[0] ?? '', lastName: parts.slice(1).join(' ') };
}
