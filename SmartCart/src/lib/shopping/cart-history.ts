import type { CartItem } from '@/lib/shared/types';

export const RESTORE_CART = /(?<!\p{L})(?:restore|recover|bring back|recreate|שחזר|שחזרי|לשחזר|משחזר|תשחזר|תשחזרי|תשחזרו|שחזרו|תחזיר|תחזירי|תחזירו|להחזיר|החזר|שחזור|استرجع|استعد|أعد|восстанови|верни)(?!\p{L})/iu;
export const REMOVE_SNACKS = /(?<!\p{L})(?:remove|skip|drop|exclude|without|leave out|בלי|ללא|תוציא|להוציא|הוצא|מוציא|תוריד|הסר|להסיר|تزيل|احذف|بدون|убери|убрать|без)(?:[^.!?]{0,40})(?:snacks?|חטיפ(?:ים)?|נשנושים|سناكات|وجبات خفيفة|снэк\p{L}*|закуск\p{L}*)(?!\p{L})/iu;
export const KEEP_SNACKS = /(?:don't (?:remove|exclude)|do not (?:remove|exclude)|לא (?:להוציא|להסיר|להוריד)|لا تحذف|не (?:убирай|удаляй))/iu;

const SNACK = /(?<!\p{L})(?:חטיפ(?:ים)?|חטיף|נשנוש(?:ים)?|במבה|ביסלי|דוריטוס|תפוצ[׳'’]?יפס|פרינגלס|קרקרים|בייגלה|פופקורן|snacks?|bamba|bisli|doritos|potato chips|crisps|pringles|pretzels?|popcorn|crackers?|سناكات|وجبات خفيفة|بامبا|دوريتوس|снэк\p{L}*|чипс\p{L}*|попкорн\p{L}*|крекер\p{L}*)(?!\p{L})/iu;

export const isSnack = (item: CartItem) => [item.product, item.original?.product ?? '', ...item.searchTerms].some(value => SNACK.test(value));
