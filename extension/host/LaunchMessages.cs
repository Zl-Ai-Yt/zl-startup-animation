// 用户界面只展示简明中文。诊断报告保留原始异常细节。
using System;
using System.Windows.Forms;
namespace ZLPreludeWindows {
    static class LaunchMessages {
        internal static string Describe(string message) {
            if (String.IsNullOrEmpty(message)) return "启动动画未能完成，请运行“兼容性自检.bat”。";
            if (message.IndexOf("already running", StringComparison.OrdinalIgnoreCase) >= 0)
                return "ChatGPT 正在运行，请使用现有窗口。";
            if (message.IndexOf("Node.js", StringComparison.OrdinalIgnoreCase) >= 0)
                return "请检查 Node.js 环境并运行“兼容性自检.bat”。";
            if (message.IndexOf("no registered", StringComparison.OrdinalIgnoreCase) >= 0)
                return "未找到已安装的 ChatGPT，请确认 Windows 版应用能正常启动。";
            if (message.IndexOf("exited immediately", StringComparison.OrdinalIgnoreCase) >= 0)
                return "ChatGPT 启动后立即退出，请稍后再试。";
            if (message.IndexOf("no longer matches", StringComparison.OrdinalIgnoreCase) >= 0)
                return "ChatGPT 安装信息已变化，请重新安装启动动画。";
            foreach (char c in message) if (c >= 0x4E00 && c <= 0x9FFF) return message;
            return "启动动画未能完成，请运行“兼容性自检.bat”并查看诊断信息。";
        }
        internal static void Show(string detail) {
            string text = Describe(detail);
            if (text != detail && !String.IsNullOrEmpty(detail))
                text += Environment.NewLine + Environment.NewLine + "诊断信息" + Environment.NewLine + detail;
            MessageBox.Show(text, "ChatGPT 启动动画", MessageBoxButtons.OK, MessageBoxIcon.Hand);
        }
    }
}
