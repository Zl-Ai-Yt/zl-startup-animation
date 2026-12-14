// The opening's mark, drawn natively on the launch cover.
// Part of the native launcher (startup-host.exe); build with extension\host\build.cmd.
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Globalization;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Xml;
using Microsoft.Win32.SafeHandles;

namespace ZLPreludeWindows {
    // A layered, topmost, non-activating popup whose content is an opaque black bitmap.
    // UpdateLayeredWindow sets position, size and pixels atomically, so the first composed
    // frame of the cover is already black, and DWM show/hide transitions are disabled.
    // The opening's own mark (index.html .brand-intro), drawn on the native cover at the same
    // size (56 CSS px) and place (window centre), so it is on screen from the moment the
    // shortcut is clicked and the page's mark later appears exactly where it already is.
    static class BrandMark {
        static System.Drawing.Drawing2D.GraphicsPath shape;
        internal static void Load(string root) {
            try {
                string html = File.ReadAllText(Path.Combine(root, "index.html"), Encoding.UTF8);
                Match block = Regex.Match(html, "class=\"brand-intro\"[\\s\\S]*?<path[^>]*\\sd=\"([^\"]+)\"");
                shape = block.Success ? Parse(block.Groups[1].Value) : null;
            } catch (Exception) { shape = null; }
        }
        static System.Drawing.Drawing2D.GraphicsPath Parse(string data) {
            if (Regex.IsMatch(data, "[AaQqSsTt]")) return null; // only M/L/H/V/C/Z are used by the mark
            var tokens = new List<string>();
            foreach (Match token in Regex.Matches(data, "[MmLlHhVvCcZz]|[-+]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?")) tokens.Add(token.Value);
            var path = new System.Drawing.Drawing2D.GraphicsPath(System.Drawing.Drawing2D.FillMode.Winding);
            char command = ' '; float x = 0, y = 0, startX = 0, startY = 0; int index = 0;
            Func<float> next = () => float.Parse(tokens[index++], CultureInfo.InvariantCulture);
            while (index < tokens.Count) {
                if (char.IsLetter(tokens[index][0])) {
                    command = tokens[index++][0];
                    if (command == 'Z' || command == 'z') { path.CloseFigure(); x = startX; y = startY; continue; }
                } else if (command == ' ' || command == 'Z' || command == 'z') { path.Dispose(); return null; }
                bool relative = char.IsLower(command);
                switch (char.ToUpperInvariant(command)) {
                    case 'M': { float nx = next(), ny = next(); if (relative) { nx += x; ny += y; } path.StartFigure(); x = startX = nx; y = startY = ny; command = relative ? 'l' : 'L'; break; }
                    case 'L': { float nx = next(), ny = next(); if (relative) { nx += x; ny += y; } path.AddLine(x, y, nx, ny); x = nx; y = ny; break; }
                    case 'H': { float nx = next(); if (relative) nx += x; path.AddLine(x, y, nx, y); x = nx; break; }
                    case 'V': { float ny = next(); if (relative) ny += y; path.AddLine(x, y, x, ny); y = ny; break; }
                    case 'C': {
                        float x1 = next(), y1 = next(), x2 = next(), y2 = next(), nx = next(), ny = next();
                        if (relative) { x1 += x; y1 += y; x2 += x; y2 += y; nx += x; ny += y; }
                        path.AddBezier(x, y, x1, y1, x2, y2, nx, ny); x = nx; y = ny; break;
                    }
                    default: path.Dispose(); return null;
                }
            }
            return path;
        }
        // Where the mark's box starts along an extent of the window (device pixels). The page
        // centres its 56 px mark in the same window and snaps the box to whole pixels by
        // rounding halves up; Math.Round rounds them to even, which put the native mark one
        // pixel beside the page's on windows of some sizes.
        internal static int Origin(int extent, float scale) { return (int)Math.Floor((extent - 56f * scale) / 2f + 0.5f); }
        // bits: a top-down 32-bit DIB of width x height, black. scale: window DPI / 96.
        // left, top: where the mark's box starts in the bitmap.
        internal static void Draw(IntPtr bits, int width, int height, float scale, int left, int top) {
            var template = shape;
            if (template == null || scale <= 0) return;
            float size = 56f * scale;
            if (size < 8 || size * 2 > Math.Min(width, height) || left < 0 || top < 0 || left + size > width || top + size > height) return;
            try {
                using (var bitmap = new System.Drawing.Bitmap(width, height, width * 4, System.Drawing.Imaging.PixelFormat.Format32bppRgb, bits))
                using (var graphics = System.Drawing.Graphics.FromImage(bitmap))
                using (var path = (System.Drawing.Drawing2D.GraphicsPath)template.Clone())
                using (var matrix = new System.Drawing.Drawing2D.Matrix()) {
                    graphics.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
                    graphics.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                    float k = size / 21f; // the mark's viewBox is 0 0 21 21
                    matrix.Translate(left, top);
                    matrix.Scale(k, k);
                    path.Transform(matrix);
                    graphics.FillPath(System.Drawing.Brushes.White, path);
                }
            } catch (Exception) { }
        }
    }
}
