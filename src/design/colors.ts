/** Colour values brought to one spelling, so equal colours count together. */

const NAMED = new Map(
  "aliceblue:f0f8ff antiquewhite:faebd7 aqua:00ffff aquamarine:7fffd4 azure:f0ffff beige:f5f5dc bisque:ffe4c4 black:000000 blanchedalmond:ffebcd blue:0000ff blueviolet:8a2be2 brown:a52a2a burlywood:deb887 cadetblue:5f9ea0 chartreuse:7fff00 chocolate:d2691e coral:ff7f50 cornflowerblue:6495ed cornsilk:fff8dc crimson:dc143c cyan:00ffff darkblue:00008b darkcyan:008b8b darkgoldenrod:b8860b darkgray:a9a9a9 darkgreen:006400 darkgrey:a9a9a9 darkkhaki:bdb76b darkmagenta:8b008b darkolivegreen:556b2f darkorange:ff8c00 darkorchid:9932cc darkred:8b0000 darksalmon:e9967a darkseagreen:8fbc8f darkslateblue:483d8b darkslategray:2f4f4f darkslategrey:2f4f4f darkturquoise:00ced1 darkviolet:9400d3 deeppink:ff1493 deepskyblue:00bfff dimgray:696969 dimgrey:696969 dodgerblue:1e90ff firebrick:b22222 floralwhite:fffaf0 forestgreen:228b22 fuchsia:ff00ff gainsboro:dcdcdc ghostwhite:f8f8ff gold:ffd700 goldenrod:daa520 gray:808080 green:008000 greenyellow:adff2f grey:808080 honeydew:f0fff0 hotpink:ff69b4 indianred:cd5c5c indigo:4b0082 ivory:fffff0 khaki:f0e68c lavender:e6e6fa lavenderblush:fff0f5 lawngreen:7cfc00 lemonchiffon:fffacd lightblue:add8e6 lightcoral:f08080 lightcyan:e0ffff lightgoldenrodyellow:fafad2 lightgray:d3d3d3 lightgreen:90ee90 lightgrey:d3d3d3 lightpink:ffb6c1 lightsalmon:ffa07a lightseagreen:20b2aa lightskyblue:87cefa lightslategray:778899 lightslategrey:778899 lightsteelblue:b0c4de lightyellow:ffffe0 lime:00ff00 limegreen:32cd32 linen:faf0e6 magenta:ff00ff maroon:800000 mediumaquamarine:66cdaa mediumblue:0000cd mediumorchid:ba55d3 mediumpurple:9370db mediumseagreen:3cb371 mediumslateblue:7b68ee mediumspringgreen:00fa9a mediumturquoise:48d1cc mediumvioletred:c71585 midnightblue:191970 mintcream:f5fffa mistyrose:ffe4e1 moccasin:ffe4b5 navajowhite:ffdead navy:000080 oldlace:fdf5e6 olive:808000 olivedrab:6b8e23 orange:ffa500 orangered:ff4500 orchid:da70d6 palegoldenrod:eee8aa palegreen:98fb98 paleturquoise:afeeee palevioletred:db7093 papayawhip:ffefd5 peachpuff:ffdab9 peru:cd853f pink:ffc0cb plum:dda0dd powderblue:b0e0e6 purple:800080 rebeccapurple:663399 red:ff0000 rosybrown:bc8f8f royalblue:4169e1 saddlebrown:8b4513 salmon:fa8072 sandybrown:f4a460 seagreen:2e8b57 seashell:fff5ee sienna:a0522d silver:c0c0c0 skyblue:87ceeb slateblue:6a5acd slategray:708090 slategrey:708090 snow:fffafa springgreen:00ff7f steelblue:4682b4 tan:d2b48c teal:008080 thistle:d8bfd8 tomato:ff6347 turquoise:40e0d0 violet:ee82ee wheat:f5deb3 white:ffffff whitesmoke:f5f5f5 yellow:ffff00 yellowgreen:9acd32 transparent:00000000"
    .split(" ")
    .map((pair) => pair.split(":") as [string, string]),
);

const byte = (value: number): string => Math.round(Math.min(255, Math.max(0, value))).toString(16).padStart(2, "0");

function hex(r: number, g: number, b: number, alpha: number): string | null {
  if (![r, g, b, alpha].every(Number.isFinite)) return null;
  return `#${byte(r)}${byte(g)}${byte(b)}${alpha >= 1 ? "" : byte(alpha * 255)}`;
}

function amount(text: string, full: number): number {
  if (text === "none") return 0;
  return text.endsWith("%") ? (Number(text.slice(0, -1)) / 100) * full : Number(text);
}

const DEGREES = new Map([["deg", 1], ["grad", 0.9], ["rad", 180 / Math.PI], ["turn", 360]]);

function degrees(text: string): number {
  const unit = /(?:deg|grad|rad|turn)$/.exec(text)?.[0];
  return unit ? Number(text.slice(0, -unit.length)) * (DEGREES.get(unit) as number) : Number(text === "none" ? 0 : text);
}

function hslToHex(parts: readonly string[], alpha: number): string | null {
  const hue = ((degrees(parts[0] as string) % 360) + 360) % 360;
  const saturation = Number.parseFloat(parts[1] as string) / 100;
  const light = Number.parseFloat(parts[2] as string) / 100;
  const channel = (n: number): number => {
    const k = (n + hue / 30) % 12;
    return (light - saturation * Math.min(light, 1 - light) * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return hex(channel(0), channel(8), channel(4), alpha);
}

export const COLOR_FUNCTIONS = /^(?:rgba?|hsla?|hwb|oklch|oklab|lab|lch|color)$/i;

/** `name` is the function name, `body` the text between its parentheses. Relative and computed colours give null. */
export function colorFromFunction(name: string, body: string): string | null {
  const lower = name.toLowerCase();
  const text = body.toLowerCase().replace(/\s+/g, " ").trim();
  if (text.length > 80 || /var\(|calc\(|^from /.test(text)) return null;
  if (lower === "oklch" || lower === "oklab" || lower === "lab" || lower === "lch" || lower === "hwb" || lower === "color") return `${lower}(${text})`;
  const parts = text.split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3 || parts.length > 4) return null;
  const alpha = parts[3] === undefined ? 1 : amount(parts[3], 1);
  if (lower.startsWith("hsl")) return hslToHex(parts, alpha);
  return hex(amount(parts[0] as string, 255), amount(parts[1] as string, 255), amount(parts[2] as string, 255), alpha);
}

/** A single word as a colour: #rgb to #rrggbbaa, and names when `named` allows them. */
export function colorFromWord(word: string, named: boolean): string | null {
  if (word.startsWith("#")) {
    const digits = word.slice(1).toLowerCase();
    if (!/^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(digits)) return null;
    const full = digits.length < 6 ? [...digits].map((c) => c + c).join("") : digits;
    return `#${full.length === 8 && full.endsWith("ff") ? full.slice(0, 6) : full}`;
  }
  const value = named ? NAMED.get(word.toLowerCase()) : undefined;
  return value === undefined ? null : `#${value}`;
}
