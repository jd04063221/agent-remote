/**
 * Hive 席位主题命名与 `@mention` 解析（对照 dsh-Go `room-names.js` 与 `rooms.js`）。
 */

import type { Seat } from "./types.js";

interface NameTheme {
  zh: readonly string[];
  en: readonly string[];
}

const NAME_THEMES: readonly NameTheme[] = [
  {
    zh: ["洋槐", "椴树", "桂花", "荔枝", "龙眼", "枇杷", "柑橘", "薄荷", "丁香", "苜蓿", "石楠", "茴香"],
    en: ["Clover", "Linden", "Acacia", "Heather", "Sage", "Thyme", "Aster", "Borage", "Willow", "Laurel", "Basil", "Lotus"],
  },
  {
    zh: ["琥珀", "玛瑙", "翡翠", "珊瑚", "青金", "碧玺", "松石", "欧泊", "水晶", "黑曜", "琉璃", "紫晶"],
    en: ["Amber", "Agate", "Jade", "Coral", "Lapis", "Opal", "Topaz", "Garnet", "Onyx", "Pearl", "Beryl", "Quartz"],
  },
  {
    zh: ["天狼", "织女", "参宿", "大角", "心宿", "毕宿", "轩辕", "河鼓", "开阳", "摇光", "天枢", "玉衡"],
    en: ["Sirius", "Vega", "Altair", "Rigel", "Deneb", "Capella", "Antares", "Polaris", "Spica", "Castor", "Procyon", "Arcturus"],
  },
  {
    zh: ["白鹭", "云雀", "雪鸮", "赤狐", "灰鲸", "水獭", "游隼", "雨燕", "猞猁", "海豚", "岩羊", "夜鹭"],
    en: ["Heron", "Lark", "Otter", "Lynx", "Finch", "Wren", "Osprey", "Marten", "Swift", "Kestrel", "Egret", "Robin"],
  },
  {
    zh: ["龙井", "毛尖", "普洱", "白毫", "银针", "寿眉", "滇红", "祁红", "乌龙", "单丛", "水仙", "雀舌"],
    en: ["Assam", "Oolong", "Sencha", "Matcha", "Keemun", "Ceylon", "Pekoe", "Chai", "Rooibos", "Jasmine", "Hojicha", "Bancha"],
  },
  {
    zh: ["昆仑", "太行", "祁连", "秦岭", "天山", "衡山", "泰山", "华山", "嵩山", "峨眉", "武夷", "黄山"],
    en: ["Denali", "Fuji", "Etna", "Olympus", "Rainier", "Shasta", "Elbrus", "Eiger", "Logan", "Atlas", "Sinai", "Teide"],
  },
  {
    zh: ["洞庭", "鄱阳", "太湖", "洱海", "漓江", "湘江", "钱塘", "澜沧", "怒江", "汾河", "渭水", "淮河"],
    en: ["Danube", "Rhine", "Seine", "Thames", "Nile", "Volga", "Loire", "Tiber", "Indus", "Yukon", "Shannon", "Rhone"],
  },
  {
    zh: ["古琴", "琵琶", "竹笛", "洞箫", "编钟", "扬琴", "二胡", "月琴", "古筝", "柳琴", "排箫", "陶埙"],
    en: ["Cello", "Viola", "Oboe", "Harp", "Lute", "Fife", "Piano", "Flute", "Sitar", "Zither", "Cornet", "Bassoon"],
  },
  {
    zh: ["朝霞", "晚霞", "薄雾", "微风", "细雨", "初雪", "晴空", "流云", "霜华", "彩虹", "星夜", "清风"],
    en: ["Cirrus", "Nimbus", "Stratus", "Aurora", "Drizzle", "Tempest", "Frost", "Mist", "Haze", "Dawn", "Dusk", "Zephyr"],
  },
  {
    zh: ["长安", "洛阳", "金陵", "姑苏", "临安", "扬州", "成都", "大理", "敦煌", "楼兰", "凉州", "襄阳"],
    en: ["Kyoto", "Vienna", "Lisbon", "Prague", "Venice", "Oslo", "Cairo", "Athens", "Geneva", "Bruges", "Porto", "Verona"],
  },
  {
    zh: ["嫦娥", "玉兔", "天宫", "神舟", "天问", "祝融", "北斗", "悟空", "墨子", "羲和", "夸父", "巡天"],
    en: ["Voyager", "Pioneer", "Cassini", "Galileo", "Hubble", "Kepler", "Juno", "Rosetta", "Viking", "Mariner", "Gemini", "Skylab"],
  },
  {
    zh: ["听雨", "观潮", "望舒", "扶摇", "青冥", "流萤", "飞鸿", "归雁", "孤舟", "疏影", "暗香", "采薇"],
    en: ["Sonnet", "Haiku", "Ballad", "Ode", "Elegy", "Lyric", "Verse", "Stanza", "Canto", "Idyll", "Sestina", "Couplet"],
  },
];

const CJK_RE = /[\u3400-\u9fff]/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function foldAscii(value: string): string {
  return value.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function themeOf(names: Iterable<string>): NameTheme | undefined {
  for (const raw of names) {
    const clean = raw.trim();
    if (!clean) continue;
    for (const theme of NAME_THEMES) {
      if (theme.zh.includes(clean) || theme.en.includes(clean)) return theme;
    }
  }
  return undefined;
}

export function validateSeatName(name: string): string {
  const clean = name.trim();
  if (CONTROL_CHARS_RE.test(clean)) {
    throw new Error("Seat name must not contain newlines or control characters");
  }
  if (clean.includes("@")) {
    throw new Error("Seat name must not contain @");
  }
  if (clean.length > 40) {
    throw new Error("Seat name must be 40 characters or fewer");
  }
  return clean;
}

/**
 * 为房间内的一个席位挑一个不重复的主题名：
 * - 若房间标题包含中文则取中文词库，否则取英文词库；
 * - 同一房间复用同一主题；不同房间尽量选不同主题。
 */
export function pickSeatName(
  roomTitle: string,
  takenInRoom: Iterable<string>,
  takenElsewhere: Iterable<string> = [],
): string {
  const lang: "zh" | "en" = CJK_RE.test(roomTitle) ? "zh" : "en";
  const roomNames = [...takenInRoom];
  const roomFolded = new Set(roomNames.map((n) => foldAscii(n.trim())));
  const otherFolded = new Set([...takenElsewhere].map((n) => foldAscii(n.trim())));

  let theme = themeOf(roomNames);
  if (!theme) {
    const usedThemes = new Set<NameTheme>();
    for (const n of takenElsewhere) {
      const t = themeOf([n]);
      if (t) usedThemes.add(t);
    }
    const available = NAME_THEMES.filter((t) => !usedThemes.has(t));
    const pool = available.length > 0 ? available : NAME_THEMES;
    let hash = 0;
    for (const ch of roomTitle) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    theme = pool[hash % pool.length]!;
  }

  const candidates = theme[lang];
  for (const c of candidates) {
    const f = foldAscii(c);
    if (!roomFolded.has(f) && !otherFolded.has(f)) return c;
  }
  for (const c of candidates) {
    if (!roomFolded.has(foldAscii(c))) return c;
  }
  let idx = roomNames.length + 1;
  while (roomFolded.has(foldAscii(`${candidates[0]!}-${idx}`))) idx++;
  return `${candidates[0]!}-${idx}`;
}

/**
 * 从消息文本中解析被 `@` 提及的席位 ID 列表（排除发送者自身）。
 * 多词自定义名优先最长匹配，再匹配单词 `@token`（匹配 seat.id / seat.name / seat.label）。
 */
export function extractMentions(
  text: string,
  seats: readonly Pick<Seat, "id" | "name" | "label">[],
  selfSeatId?: string,
): string[] {
  const raw = text ?? "";
  const found: string[] = [];
  const spans: Array<[number, number]> = [];
  const overlaps = (start: number, end: number) => spans.some(([s, e]) => start < e && end > s);

  const eligible = seats.filter((s) => s.id !== selfSeatId);
  const foldedRaw = foldAscii(raw);

  // 1. 多词自定义名最长匹配优先
  const spaced = eligible
    .filter((s) => s.name && /\s/.test(s.name))
    .sort((a, b) => (b.name!.length - a.name!.length));
  for (const seat of spaced) {
    const pattern = new RegExp(
      `(?<![A-Za-z0-9_./-])@${escapeRegExp(foldAscii(seat.name!))}(?![\\p{L}\\p{N}_/-])`,
      "gu",
    );
    for (const match of foldedRaw.matchAll(pattern)) {
      const start = match.index ?? 0;
      const end = start + match[0].length;
      if (overlaps(start, end)) continue;
      spans.push([start, end]);
      if (!found.includes(seat.id)) found.push(seat.id);
    }
  }

  // 2. 常规 `@token`
  const tokenRe = /(?<![A-Za-z0-9_./-])@([\p{L}\p{N}_-]+)(?![A-Za-z0-9_/-])/gu;
  for (const match of raw.matchAll(tokenRe)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (overlaps(start, end)) continue;
    const token = match[1]!;
    const folded = foldAscii(token);
    const seat =
      eligible.find((s) => foldAscii(s.id) === folded) ??
      eligible.find((s) => s.name && foldAscii(s.name) === folded) ??
      eligible.find((s) => s.label && foldAscii(s.label) === folded) ??
      eligible.find((s) => s.name && /[^\x00-\x7f]/.test(s.name) && token.startsWith(s.name));
    if (seat && !found.includes(seat.id)) {
      spans.push([start, end]);
      found.push(seat.id);
    }
  }

  return found;
}
