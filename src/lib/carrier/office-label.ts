// One readable line per stop-desk office — written ONCE, here.
//
// Two screens show this list: the customer's checkout and the agent console.
// They are different repositories on different deploys, so the only way they
// can be guaranteed to say the same thing is for neither of them to decide
// it. /api/delivery sends the finished line and both just print it.
//
// Four copies of the delivery-price rule is how this shop once quoted 1,100
// and charged 850. Two copies of an office name is how an agent and a
// customer end up discussing different counters on the phone.

type Office = {
  hubId: string | null;
  name: string;
  nameAr: string | null;
  commune: string | null;
};

// "Bir Touta" and "Birtouta" are the same town; so are "Ain El Beida" and
// "Ain Beida". Spelling, spacing and articles differ between ZR's office
// list and its commune list, so names are only ever compared through this.
const loose = (s: string | null | undefined) =>
  String(s ?? "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\b(el|al|les|la|le)\b/g, "")
    .replace(/[^a-z0-9]+/g, "");

/**
 * Add a `label` to every office in ONE wilaya's list, and sort them the way
 * they should be read.
 *
 * The Arabic name carries it. The commune is added after it only when it
 * actually tells the reader something new:
 *
 *   - Oran's three counters all sit inside Oran commune, so "— Oran" on
 *     every line is noise, and mixes Latin into a right-to-left list.
 *   - «مكتب بئرتوتة» in Bir Touta is the same word twice in two scripts.
 *   - «مكتب الجمهورية» in Les Eucalyptus is NOT obvious, and that line is
 *     the whole reason this function exists.
 */
export function labelOffices<T extends Office>(offices: T[]): (T & { label: string })[] {
  const list = offices.filter((o) => o && o.name);
  const spread = new Set(list.map((o) => String(o.commune ?? ""))).size > 1;

  return list
    .map((o) => {
      const shown = o.nameAr || o.name;
      const adds =
        spread &&
        !!o.commune &&
        String(o.commune) !== String(shown) &&
        loose(o.commune) !== loose(o.name);
      return { ...o, label: adds ? `${shown} — ${o.commune}` : shown };
    })
    .sort((a, b) => a.label.localeCompare(b.label, "ar"));
}
