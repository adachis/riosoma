import { z } from 'zod';

/** Numeric API IDs stay strings internally.  Unsafe integers are refused before they can collide. */
export const SmartsheetId = z.number().int().positive().refine(Number.isSafeInteger).transform(String);
