// Minimal strict JSON reader/writer for the launcher's own small documents.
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
    // Minimal strict JSON for the launcher's own small documents (installation record,
    // runner pipe, caches, report). Loading System.Web.Extensions' JavaScriptSerializer
    // cost ~28 ms on the first launch step; this has no dependencies.
    // Objects -> Dictionary<string, object>, arrays -> object[], integers -> int (or long),
    // other numbers -> double, plus string, bool and null.
    static class Json {
        internal static object Parse(string text) {
            int index = 0;
            object value = ReadValue(text, ref index, 0);
            SkipSpace(text, ref index);
            if (index != text.Length) throw new FormatException("Unexpected data after the JSON value.");
            return value;
        }

        static void SkipSpace(string text, ref int index) {
            while (index < text.Length && (text[index] == ' ' || text[index] == '\t' || text[index] == '\r' || text[index] == '\n' || text[index] == (char)0xFEFF)) index++;
        }

        static object ReadValue(string text, ref int index, int depth) {
            if (depth > 32) throw new FormatException("JSON nesting is too deep.");
            SkipSpace(text, ref index);
            if (index >= text.Length) throw new FormatException("Unexpected end of JSON.");
            char c = text[index];
            if (c == '{') {
                var values = new Dictionary<string, object>();
                index++; SkipSpace(text, ref index);
                if (index < text.Length && text[index] == '}') { index++; return values; }
                while (true) {
                    SkipSpace(text, ref index);
                    if (index >= text.Length || text[index] != '"') throw new FormatException("Expected a JSON property name.");
                    string key = ReadString(text, ref index);
                    SkipSpace(text, ref index);
                    if (index >= text.Length || text[index] != ':') throw new FormatException("Expected ':' in JSON.");
                    index++;
                    values[key] = ReadValue(text, ref index, depth + 1);
                    SkipSpace(text, ref index);
                    if (index < text.Length && text[index] == ',') { index++; continue; }
                    if (index < text.Length && text[index] == '}') { index++; return values; }
                    throw new FormatException("Expected ',' or '}' in JSON.");
                }
            }
            if (c == '[') {
                var items = new List<object>();
                index++; SkipSpace(text, ref index);
                if (index < text.Length && text[index] == ']') { index++; return items.ToArray(); }
                while (true) {
                    items.Add(ReadValue(text, ref index, depth + 1));
                    SkipSpace(text, ref index);
                    if (index < text.Length && text[index] == ',') { index++; continue; }
                    if (index < text.Length && text[index] == ']') { index++; return items.ToArray(); }
                    throw new FormatException("Expected ',' or ']' in JSON.");
                }
            }
            if (c == '"') return ReadString(text, ref index);
            if (string.CompareOrdinal(text, index, "true", 0, 4) == 0) { index += 4; return true; }
            if (string.CompareOrdinal(text, index, "false", 0, 5) == 0) { index += 5; return false; }
            if (string.CompareOrdinal(text, index, "null", 0, 4) == 0) { index += 4; return null; }
            int start = index;
            if (index < text.Length && text[index] == '-') index++;
            while (index < text.Length && (char.IsDigit(text[index]) || text[index] == '.' || text[index] == 'e' || text[index] == 'E' || text[index] == '+' || text[index] == '-')) index++;
            string number = text.Substring(start, index - start);
            if (number.Length == 0 || number == "-") throw new FormatException("Invalid JSON value.");
            int whole; long large; double real;
            if (number.IndexOfAny(new[] { '.', 'e', 'E' }) < 0) {
                if (int.TryParse(number, System.Globalization.NumberStyles.AllowLeadingSign, System.Globalization.CultureInfo.InvariantCulture, out whole)) return whole;
                if (long.TryParse(number, System.Globalization.NumberStyles.AllowLeadingSign, System.Globalization.CultureInfo.InvariantCulture, out large)) return large;
            }
            if (double.TryParse(number, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out real)) return real;
            throw new FormatException("Invalid JSON number.");
        }

        static string ReadString(string text, ref int index) {
            var value = new StringBuilder();
            index++;
            while (index < text.Length) {
                char c = text[index++];
                if (c == '"') return value.ToString();
                if (c < ' ') throw new FormatException("Control character in JSON string.");
                if (c != '\\') { value.Append(c); continue; }
                if (index >= text.Length) break;
                char escape = text[index++];
                switch (escape) {
                    case '"': value.Append('"'); break;
                    case '\\': value.Append('\\'); break;
                    case '/': value.Append('/'); break;
                    case 'b': value.Append('\b'); break;
                    case 'f': value.Append('\f'); break;
                    case 'n': value.Append('\n'); break;
                    case 'r': value.Append('\r'); break;
                    case 't': value.Append('\t'); break;
                    case 'u':
                        if (index + 4 > text.Length) throw new FormatException("Invalid JSON escape.");
                        value.Append((char)Convert.ToInt32(text.Substring(index, 4), 16)); index += 4; break;
                    default: throw new FormatException("Invalid JSON escape.");
                }
            }
            throw new FormatException("Unterminated JSON string.");
        }

        internal static string Write(object value) {
            var output = new StringBuilder();
            WriteValue(output, value, 0);
            return output.ToString();
        }

        static void WriteValue(StringBuilder output, object value, int depth) {
            if (depth > 32) throw new FormatException("JSON nesting is too deep.");
            if (value == null) { output.Append("null"); return; }
            var text = value as string;
            if (text != null) { WriteString(output, text); return; }
            if (value is bool) { output.Append((bool)value ? "true" : "false"); return; }
            if (value is int || value is long || value is uint) { output.Append(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture)); return; }
            if (value is double || value is float) {
                double number = Convert.ToDouble(value, System.Globalization.CultureInfo.InvariantCulture);
                if (double.IsNaN(number) || double.IsInfinity(number)) { output.Append("null"); return; }
                output.Append(number.ToString("R", System.Globalization.CultureInfo.InvariantCulture)); return;
            }
            var map = value as IDictionary<string, object>;
            if (map != null) {
                output.Append('{');
                bool first = true;
                foreach (var pair in map) {
                    if (!first) output.Append(',');
                    first = false;
                    WriteString(output, pair.Key); output.Append(':'); WriteValue(output, pair.Value, depth + 1);
                }
                output.Append('}'); return;
            }
            var list = value as System.Collections.IEnumerable;
            if (list != null) {
                output.Append('[');
                bool first = true;
                foreach (object item in list) {
                    if (!first) output.Append(',');
                    first = false;
                    WriteValue(output, item, depth + 1);
                }
                output.Append(']'); return;
            }
            throw new FormatException("Unsupported JSON value.");
        }

        static void WriteString(StringBuilder output, string value) {
            output.Append('"');
            foreach (char c in value) {
                switch (c) {
                    case '"': output.Append("\\\""); break;
                    case '\\': output.Append("\\\\"); break;
                    case '\n': output.Append("\\n"); break;
                    case '\r': output.Append("\\r"); break;
                    case '\t': output.Append("\\t"); break;
                    default:
                        if (c < ' ' || c == (char)0x2028 || c == (char)0x2029) output.Append("\\u").Append(((int)c).ToString("x4"));
                        else output.Append(c);
                        break;
                }
            }
            output.Append('"');
        }
    }
}
