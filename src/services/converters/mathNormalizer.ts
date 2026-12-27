const BS = String.fromCharCode(92); // '\'

export const GREEK_TO_LATEX: Record<string, string> = {
  'α': `${BS}alpha`, 'β': `${BS}beta`, 'γ': `${BS}gamma`, 'δ': `${BS}delta`,
  'ε': `${BS}varepsilon`, 'ζ': `${BS}zeta`, 'η': `${BS}eta`, 'θ': `${BS}theta`,
  'ι': `${BS}iota`, 'κ': `${BS}kappa`, 'λ': `${BS}lambda`, 'μ': `${BS}mu`,
  'ν': `${BS}nu`, 'ξ': `${BS}xi`, 'π': `${BS}pi`, 'ρ': `${BS}rho`,
  'σ': `${BS}sigma`, 'τ': `${BS}tau`, 'υ': `${BS}upsilon`, 'φ': `${BS}varphi`,
  'ϕ': `${BS}phi`, 'χ': `${BS}chi`, 'ψ': `${BS}psi`, 'ω': `${BS}omega`,
  'Γ': `${BS}Gamma`, 'Δ': `${BS}Delta`, 'Θ': `${BS}Theta`, 'Λ': `${BS}Lambda`,
  'Ξ': `${BS}Xi`, 'Π': `${BS}Pi`, 'Σ': `${BS}Sigma`, 'Φ': `${BS}Phi`,
  'Ψ': `${BS}Psi`, 'Ω': `${BS}Omega`,
};

/**
 * Переводит символы Unicode Mathematical Alphanumeric Symbols (U+1D400..U+1D7FF:
 * 𝑥, 𝑡, 𝑅, 𝑀, 𝑄, 𝑓, 𝑇, 𝟎..𝟗 и др.) в обычные ASCII-символы,
 * чтобы корректно работали индексы, формулы и LaTeX.
 */
export function normalizeMathAlphanumerics(str: string): string {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0)!;
    if (cp >= 0x1d400 && cp <= 0x1d433) {
      const offset = cp - 0x1d400;
      out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
    } else if (cp >= 0x1d434 && cp <= 0x1d467) {
      const offset = cp - 0x1d434;
      out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
    } else if (cp === 0x210e) {
      out += 'h';
    } else if (cp >= 0x1d468 && cp <= 0x1d49b) {
      const offset = cp - 0x1d468;
      out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
    } else if (cp >= 0x1d5a0 && cp <= 0x1d5d3) {
      const offset = cp - 0x1d5a0;
      out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
    } else if (cp >= 0x1d5d4 && cp <= 0x1d607) {
      const offset = cp - 0x1d5d4;
      out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
    } else if (cp >= 0x1d608 && cp <= 0x1d63b) {
      const offset = cp - 0x1d608;
      out += String.fromCharCode(offset < 26 ? 65 + offset : 97 + (offset - 26));
    } else if (cp >= 0x1d7ce && cp <= 0x1d7ff) {
      out += String.fromCharCode(48 + ((cp - 0x1d7ce) % 10));
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Очищает сгенерированную строку LaTeX, заменяет оставшиеся Unicode-символы
 * и оборачивает русские слова/предлоги в `\text{...}`.
 */
export function cleanConvertedLatex(raw: string): string {
  let res = raw
    .replace(/[\u2061\u2062\u2063\u200B\uFEFF]/g, '')
    .replace(/\$/g, '')
    .replace(/│/g, '|')
    .replace(/\s+/g, ' ')
    .trim();

  res = res.replace(/(?<!\\)%/g, `${BS}%`);
  res = unicodeMathToLatex(res);

  const existingTexts: Array<string> = [];
  res = res.replace(/\\text\{([^}]*)\}/g, (_m, inner) => {
    const idx = existingTexts.push(inner) - 1;
    return `@@TXT_${idx}@@`;
  });

  res = res.replace(/(\s*)([а-яА-ЯёЁ]+(?:[\s/-]+[а-яА-ЯёЁ]+)*)(\s*)/g, (_m, sp1, words, sp2) => {
    return `${sp1 ? ' ' : ''}${BS}text{${sp1 ? ' ' : ''}${words}${sp2 ? ' ' : ''}}${sp2 ? ' ' : ''}`;
  });

  res = res.replace(/@@TXT_(\d+)@@/g, (_m, idxStr) => `${BS}text{${existingTexts[Number(idxStr)]}}`);

  return res.replace(/\s+/g, ' ').trim();
}

/**
 * Переводит Unicode-математические символы, греческие буквы и диакритические знаки в LaTeX.
 */
export function unicodeMathToLatex(str: string): string {
  const normalizedStr = normalizeMathAlphanumerics(str)
    .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u0307˙]/g, `${BS}dot{$1}`)
    .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u0302ˆ]/g, `${BS}hat{$1}`)
    .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u20D7→]/g, `${BS}vec{$1}`)
    .replace(/([A-Za-zα-ωΑ-Ω])\s*[\u0304¯]/g, `${BS}bar{$1}`);

  const extraMap: Record<string, string> = {
    '×': `${BS}cdot `, '⋅': `${BS}cdot `, '·': `${BS}cdot `, '÷': `${BS}div `,
    '±': `${BS}pm `, '∓': `${BS}mp `, '≈': `${BS}approx `, '≠': `${BS}neq `,
    '≤': `${BS}le `, '≥': `${BS}ge `, '≪': `${BS}ll `, '≫': `${BS}gg `,
    '∞': `${BS}infty `, '∂': `${BS}partial `, '∇': `${BS}nabla `,
    '∫': `${BS}int `, '∬': `${BS}iint `, '∮': `${BS}oint `,
    '∑': `${BS}sum `, '∏': `${BS}prod `, '√': `${BS}sqrt `,
    '→': `${BS}to `, '⇒': `${BS}Rightarrow `, '⇔': `${BS}Leftrightarrow `,
    '∈': `${BS}in `, '∉': `${BS}notin `, '⊂': `${BS}subset `, '∪': `${BS}cup `, '∩': `${BS}cap `,
    '∀': `${BS}forall `, '∃': `${BS}exists `, '°': `^{${BS}circ}`,
    '²': '^{2}', '³': '^{3}', '¹': '^{1}',
  };
  let res = '';
  for (const ch of normalizedStr) {
    if (GREEK_TO_LATEX[ch]) {
      res += `${GREEK_TO_LATEX[ch]} `;
    } else if (extraMap[ch]) {
      res += extraMap[ch];
    } else {
      res += ch;
    }
  }
  return res;
}

/**
 * Переводит юникод-надстрочные и юникод-подстрочные символы в LaTeX (`$_{...}$`, `$^{...}$`).
 */
export function convertUnicodeScriptsToLatex(text: string): string {
  const supMap: Record<string, string> = {
    '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4',
    '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
    '⁺': '+', '⁻': '-', '⁼': '=', '⁽': '(', '⁾': ')',
    'ᵃ': 'a', 'ᵇ': 'b', 'ᶜ': 'c', 'ᵈ': 'd', 'ᵉ': 'e', 'ᶠ': 'f', 'ᵍ': 'g',
    'ʰ': 'h', 'ⁱ': 'i', 'ʲ': 'j', 'ᵏ': 'k', 'ˡ': 'l', 'ᵐ': 'm', 'ⁿ': 'n',
    'ᵒ': 'o', 'ᵖ': 'p', 'ʳ': 'r', 'ˢ': 's', 'ᵗ': 't', 'ᵘ': 'u', 'ᵛ': 'v',
    'ʷ': 'w', 'ˣ': 'x', 'ʸ': 'y', 'ᶻ': 'z',
    'ᵅ': `${BS}alpha`, 'ᵝ': `${BS}beta`, 'ᵞ': `${BS}gamma`, 'ᵟ': `${BS}delta`,
    'ᵋ': `${BS}varepsilon`, 'ᶿ': `${BS}theta`, 'ᶥ': `${BS}iota`, 'ᶲ': `${BS}varphi`,
  };
  const subMap: Record<string, string> = {
    '₀': '0', '₁': '1', '₂': '2', '₃': '3', '₄': '4',
    '₅': '5', '₆': '6', '₇': '7', '₈': '8', '₉': '9',
    '₊': '+', '₋': '-', '₌': '=', '₍': '(', '₎': ')',
    'ₐ': 'a', 'ₑ': 'e', 'ₒ': 'o', 'ₓ': 'x', 'ᵢ': 'i', 'ᵣ': 'r', 'ᵤ': 'u', 'ᵥ': 'v',
    'ₕ': 'h', 'ₖ': 'k', 'ₗ': 'l', 'ₘ': 'm', 'ₙ': 'n', 'ₚ': 'p', 'ₛ': 's', 'ₜ': 't',
  };

  const supRegex = /([A-Za-z0-9α-ωΑ-Ω∫∑)\]}])([⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵅᵝᵞᵟᵋᶿᶥᶲ]+)/g;
  const subRegex = /([A-Za-z0-9α-ωΑ-Ω∫∑)\]}])([₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₒₓᵢᵣᵤᵥₕₖₗₘₙₚₛₜ]+)/g;

  let out = text.replace(subRegex, (_m, base, subChars) => {
    const mapped = [...subChars].map((c) => subMap[c] || c).join('');
    return `${base}$_{${mapped}}$`;
  });

  out = out.replace(supRegex, (_m, base, supChars) => {
    const mapped = [...supChars].map((c) => supMap[c] || c).join('');
    return `${base}$^{${mapped}}$`;
  });

  out = out.replace(/(\$_\{[^}]+\}\$)\s*([⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᵅᵝᵞᵟᵋᶿᶥᶲ]+)/g, (_m, subPart, supChars) => {
    const mapped = [...supChars].map((c) => supMap[c] || c).join('');
    return `${subPart}$^{${mapped}}$`;
  });

  out = out.replace(/([∫∑])\$_\{([^}]+)\}\$\$\^\{([^}]+)\}\$/g, '$1$_{$2}^{$3}$');

  return out;
}

