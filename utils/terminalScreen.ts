const SCROLLBACK_LIMIT = 400;

function blankRow(cols: number): string[] {
  return new Array<string>(cols).fill(" ");
}

export class TerminalScreen {
  private readonly cols: number;
  private readonly rows: number;
  private grid: string[][];
  private scrollback: string[][] = [];
  private cursorRow = 0;
  private cursorCol = 0;
  private savedRow = 0;
  private savedCol = 0;
  private scrollTop = 0;
  private scrollBottom: number;
  private wrapPending = false;
  private pending = "";
  private altScreen = false;
  private mainGrid: string[][] | null = null;
  private mainScrollback: string[][] | null = null;
  private mainCursor: [number, number] | null = null;

  constructor(cols = 100, rows = 40) {
    this.cols = cols;
    this.rows = rows;
    this.scrollBottom = rows - 1;
    this.grid = Array.from({ length: rows }, () => blankRow(cols));
  }

  write(data: string): void {
    this.pending += data;
    const s = this.pending;
    let i = 0;

    while (i < s.length) {
      const ch = s[i];

      if (ch === "\x1b") {
        const consumed = this.consumeEscape(s, i);
        if (consumed === 0) break;
        i += consumed;
        continue;
      }

      i += 1;

      if (ch === "\r") {
        this.cursorCol = 0;
        this.wrapPending = false;
      } else if (ch === "\n") {
        this.lineFeed();
        this.wrapPending = false;
      } else if (ch === "\b") {
        this.cursorCol = Math.max(0, this.cursorCol - 1);
        this.wrapPending = false;
      } else if (ch === "\t") {
        this.cursorCol = Math.min(this.cols - 1, (Math.floor(this.cursorCol / 8) + 1) * 8);
        this.wrapPending = false;
      } else if (ch >= " " && ch !== "\x7f") {
        this.putChar(ch);
      }
    }

    this.pending = s.slice(i);
  }

  snapshot(maxLines = 60, maxChars = 3500): string {
    const allRows = [...this.scrollback, ...this.grid];
    const lines = allRows.map((row) => row.join("").replace(/\s+$/, ""));
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    let start = Math.max(0, lines.length - maxLines);
    while (start < lines.length - 1 && lines[start] === "") start += 1;
    let text = lines.slice(start).join("\n");
    if (text.length > maxChars) text = text.slice(text.length - maxChars);
    return text;
  }

  private putChar(ch: string): void {
    if (this.wrapPending) {
      this.cursorCol = 0;
      this.lineFeed();
      this.wrapPending = false;
    }

    this.grid[this.cursorRow][this.cursorCol] = ch;

    if (this.cursorCol >= this.cols - 1) {
      this.cursorCol = this.cols - 1;
      this.wrapPending = true;
    } else {
      this.cursorCol += 1;
    }
  }

  private lineFeed(): void {
    if (this.cursorRow === this.scrollBottom) {
      this.scrollUp(1);
    } else if (this.cursorRow < this.rows - 1) {
      this.cursorRow += 1;
    }
  }

  private reverseIndex(): void {
    if (this.cursorRow === this.scrollTop) {
      this.scrollDown(1);
    } else if (this.cursorRow > 0) {
      this.cursorRow -= 1;
    }
  }

  private scrollUp(count = 1): void {
    const n = Math.max(1, count);
    for (let k = 0; k < n; k++) {
      if (this.scrollTop === 0) {
        this.scrollback.push(this.grid[0].slice());
        if (this.scrollback.length > SCROLLBACK_LIMIT) this.scrollback.shift();
      }
      this.grid.splice(this.scrollTop, 1);
      this.grid.splice(this.scrollBottom, 0, blankRow(this.cols));
    }
  }

  private scrollDown(count = 1): void {
    const n = Math.max(1, count);
    for (let k = 0; k < n; k++) {
      this.grid.splice(this.scrollBottom, 1);
      this.grid.splice(this.scrollTop, 0, blankRow(this.cols));
    }
  }

  private consumeEscape(s: string, i: number): number {
    if (i + 1 >= s.length) return 0;
    const next = s[i + 1];

    if (next === "[") {
      let j = i + 2;
      while (j < s.length) {
        const code = s.charCodeAt(j);
        if (code >= 0x40 && code <= 0x7e) break;
        j += 1;
      }
      if (j >= s.length) return 0;
      this.handleCsi(s.slice(i + 2, j), s[j]);
      return j - i + 1;
    }

    if (next === "]") {
      let j = i + 2;
      while (j < s.length) {
        if (s[j] === "\x07") return j - i + 1;
        if (s[j] === "\x1b" && s[j + 1] === "\\") return j - i + 2;
        if (s[j] === "\x1b" && j + 1 >= s.length) return 0;
        j += 1;
      }
      return 0;
    }

    if (next === "P" || next === "^" || next === "_") {
      let j = i + 2;
      while (j < s.length - 1) {
        if (s[j] === "\x1b" && s[j + 1] === "\\") return j - i + 2;
        j += 1;
      }
      return 0;
    }

    if ("()#%+-./".includes(next)) {
      if (i + 2 >= s.length) return 0;
      return 3;
    }

    this.handleEsc(next);
    return 2;
  }

  private handleEsc(esc: string): void {
    if (esc === "7") {
      this.savedRow = this.cursorRow;
      this.savedCol = this.cursorCol;
    } else if (esc === "8") {
      this.cursorRow = this.savedRow;
      this.cursorCol = this.savedCol;
      this.wrapPending = false;
    } else if (esc === "M") {
      this.reverseIndex();
    } else if (esc === "D") {
      this.lineFeed();
    } else if (esc === "E") {
      this.cursorCol = 0;
      this.lineFeed();
    } else if (esc === "c") {
      this.reset();
    }
  }

  private handleCsi(body: string, final: string): void {
    if (body.startsWith("?")) {
      if (final === "h" || final === "l") {
        for (const part of body.slice(1).split(";")) {
          const mode = Number(part);
          if (mode === 1049 || mode === 47) {
            if (final === "h") this.enterAltScreen();
            else this.leaveAltScreen();
          }
        }
      }
      return;
    }

    if (body.startsWith(">") || body.startsWith("=") || body.startsWith("!")) return;

    const cleanBody = body.replace(/[^0-9;]/g, "");
    const params = cleanBody.split(";").map((p) => (p === "" ? 0 : Number(p)));
    const param = (index: number, fallback: number): number => {
      const value = params[index];
      return value && value > 0 ? value : fallback;
    };

    this.wrapPending = false;

    switch (final) {
      case "A":
        this.cursorRow = Math.max(0, this.cursorRow - param(0, 1));
        break;
      case "B":
        this.cursorRow = Math.min(this.rows - 1, this.cursorRow + param(0, 1));
        break;
      case "C":
        this.cursorCol = Math.min(this.cols - 1, this.cursorCol + param(0, 1));
        break;
      case "D":
        this.cursorCol = Math.max(0, this.cursorCol - param(0, 1));
        break;
      case "E":
        this.cursorRow = Math.min(this.rows - 1, this.cursorRow + param(0, 1));
        this.cursorCol = 0;
        break;
      case "F":
        this.cursorRow = Math.max(0, this.cursorRow - param(0, 1));
        this.cursorCol = 0;
        break;
      case "G":
        this.cursorCol = Math.max(0, Math.min(this.cols - 1, param(0, 1) - 1));
        break;
      case "d":
        this.cursorRow = Math.max(0, Math.min(this.rows - 1, param(0, 1) - 1));
        break;
      case "H":
      case "f":
        this.cursorRow = Math.max(0, Math.min(this.rows - 1, param(0, 1) - 1));
        this.cursorCol = Math.max(0, Math.min(this.cols - 1, param(1, 1) - 1));
        break;
      case "J":
        this.eraseDisplay(params[0] ?? 0);
        break;
      case "K":
        this.eraseLine(params[0] ?? 0);
        break;
      case "L":
        this.insertLines(param(0, 1));
        break;
      case "M":
        this.deleteLines(param(0, 1));
        break;
      case "P":
        this.deleteChars(param(0, 1));
        break;
      case "@":
        this.insertChars(param(0, 1));
        break;
      case "X":
        this.eraseChars(param(0, 1));
        break;
      case "S":
        this.scrollUp(param(0, 1));
        break;
      case "T":
        this.scrollDown(param(0, 1));
        break;
      case "r": {
        const top = param(0, 1) - 1;
        const bottom = (params[1] && params[1] > 0 ? params[1] : this.rows) - 1;
        if (top >= 0 && bottom < this.rows && top < bottom) {
          this.scrollTop = top;
          this.scrollBottom = bottom;
          this.cursorRow = 0;
          this.cursorCol = 0;
        }
        break;
      }
      case "s":
        this.savedRow = this.cursorRow;
        this.savedCol = this.cursorCol;
        break;
      case "u":
        this.cursorRow = this.savedRow;
        this.cursorCol = this.savedCol;
        break;
    }
  }

  private eraseDisplay(mode: number): void {
    if (mode === 2 || mode === 3) {
      this.grid = Array.from({ length: this.rows }, () => blankRow(this.cols));
      if (mode === 3) this.scrollback = [];
    } else if (mode === 0) {
      for (let c = this.cursorCol; c < this.cols; c++) this.grid[this.cursorRow][c] = " ";
      for (let r = this.cursorRow + 1; r < this.rows; r++) this.grid[r] = blankRow(this.cols);
    } else if (mode === 1) {
      for (let r = 0; r < this.cursorRow; r++) this.grid[r] = blankRow(this.cols);
      for (let c = 0; c <= this.cursorCol; c++) this.grid[this.cursorRow][c] = " ";
    }
  }

  private eraseLine(mode: number): void {
    if (mode === 0) {
      for (let c = this.cursorCol; c < this.cols; c++) this.grid[this.cursorRow][c] = " ";
    } else if (mode === 1) {
      for (let c = 0; c <= this.cursorCol; c++) this.grid[this.cursorRow][c] = " ";
    } else {
      this.grid[this.cursorRow] = blankRow(this.cols);
    }
  }

  private insertLines(count: number): void {
    if (this.cursorRow < this.scrollTop || this.cursorRow > this.scrollBottom) return;
    for (let k = 0; k < count; k++) {
      this.grid.splice(this.scrollBottom, 1);
      this.grid.splice(this.cursorRow, 0, blankRow(this.cols));
    }
  }

  private deleteLines(count: number): void {
    if (this.cursorRow < this.scrollTop || this.cursorRow > this.scrollBottom) return;
    for (let k = 0; k < count; k++) {
      this.grid.splice(this.cursorRow, 1);
      this.grid.splice(this.scrollBottom, 0, blankRow(this.cols));
    }
  }

  private insertChars(count: number): void {
    const row = this.grid[this.cursorRow];
    for (let k = 0; k < count; k++) {
      row.splice(this.cursorCol, 0, " ");
      row.pop();
    }
  }

  private deleteChars(count: number): void {
    const row = this.grid[this.cursorRow];
    for (let k = 0; k < count; k++) {
      row.splice(this.cursorCol, 1);
      row.push(" ");
    }
  }

  private eraseChars(count: number): void {
    const row = this.grid[this.cursorRow];
    for (let c = this.cursorCol; c < Math.min(this.cols, this.cursorCol + count); c++) row[c] = " ";
  }

  private enterAltScreen(): void {
    if (this.altScreen) return;
    this.altScreen = true;
    this.mainGrid = this.grid;
    this.mainScrollback = this.scrollback;
    this.mainCursor = [this.cursorRow, this.cursorCol];
    this.grid = Array.from({ length: this.rows }, () => blankRow(this.cols));
    this.scrollback = [];
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.wrapPending = false;
  }

  private leaveAltScreen(): void {
    if (!this.altScreen) return;
    this.altScreen = false;
    if (this.mainGrid) this.grid = this.mainGrid;
    if (this.mainScrollback) this.scrollback = this.mainScrollback;
    if (this.mainCursor) {
      this.cursorRow = this.mainCursor[0];
      this.cursorCol = this.mainCursor[1];
    }
    this.mainGrid = null;
    this.mainScrollback = null;
    this.mainCursor = null;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.wrapPending = false;
  }

  private reset(): void {
    this.grid = Array.from({ length: this.rows }, () => blankRow(this.cols));
    this.scrollback = [];
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.savedRow = 0;
    this.savedCol = 0;
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.wrapPending = false;
  }
}
