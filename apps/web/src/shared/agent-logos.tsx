import type { ReactNode } from "react";
import { MCP_URL } from "./constants";

interface IconGlyph {
  title: string;
  path: string;
}

const SIANTHROPIC: IconGlyph = {
  title: "Anthropic",
  path: "M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z",
};
const SICLAUDE: IconGlyph = {
  title: "Claude",
  path: "m4.7144 15.9555 4.7174-2.6471.079-.2307-.079-.1275h-.2307l-.7893-.0486-2.6956-.0729-2.3375-.0971-2.2646-.1214-.5707-.1215-.5343-.7042.0546-.3522.4797-.3218.686.0608 1.5179.1032 2.2767.1578 1.6514.0972 2.4468.255h.3886l.0546-.1579-.1336-.0971-.1032-.0972L6.973 9.8356l-2.55-1.6879-1.3356-.9714-.7225-.4918-.3643-.4614-.1578-1.0078.6557-.7225.8803.0607.2246.0607.8925.686 1.9064 1.4754 2.4893 1.8336.3643.3035.1457-.1032.0182-.0728-.164-.2733-1.3539-2.4467-1.445-2.4893-.6435-1.032-.17-.6194c-.0607-.255-.1032-.4674-.1032-.7285L6.287.1335 6.6997 0l.9957.1336.419.3642.6192 1.4147 1.0018 2.2282 1.5543 3.0296.4553.8985.2429.8318.091.255h.1579v-.1457l.1275-1.706.2368-2.0947.2307-2.6957.0789-.7589.3764-.9107.7468-.4918.5828.2793.4797.686-.0668.4433-.2853 1.8517-.5586 2.9021-.3643 1.9429h.2125l.2429-.2429.9835-1.3053 1.6514-2.0643.7286-.8196.85-.9046.5464-.4311h1.0321l.759 1.1293-.34 1.1657-1.0625 1.3478-.8804 1.1414-1.2628 1.7-.7893 1.36.0729.1093.1882-.0183 2.8535-.607 1.5421-.2794 1.8396-.3157.8318.3886.091.3946-.3278.8075-1.967.4857-2.3072.4614-3.4364.8136-.0425.0304.0486.0607 1.5482.1457.6618.0364h1.621l3.0175.2247.7892.522.4736.6376-.079.4857-1.2142.6193-1.6393-.3886-3.825-.9107-1.3113-.3279h-.1822v.1093l1.0929 1.0686 2.0035 1.8092 2.5075 2.3314.1275.5768-.3218.4554-.34-.0486-2.2039-1.6575-.85-.7468-1.9246-1.621h-.1275v.17l.4432.6496 2.3436 3.5214.1214 1.0807-.17.3521-.6071.2125-.6679-.1214-1.3721-1.9246L14.38 17.959l-1.1414-1.9428-.1397.079-.674 7.2552-.3156.3703-.7286.2793-.6071-.4614-.3218-.7468.3218-1.4753.3886-1.9246.3157-1.53.2853-1.9004.17-.6314-.0121-.0425-.1397.0182-1.4328 1.9672-2.1796 2.9446-1.7243 1.8456-.4128.164-.7164-.3704.0667-.6618.4008-.5889 2.386-3.0357 1.4389-1.882.929-1.0868-.0062-.1579h-.0546l-6.3385 4.1164-1.1293.1457-.4857-.4554.0608-.7467.2307-.2429 1.9064-1.3114Z",
};
const SICLAUDECODE: IconGlyph = {
  title: "Claude Code",
  path: "M21 10.5h3v3h-3v3h-1.5v3H18v-3h-1.5v3H15v-3H9v3H7.5v-3H6v3H4.5v-3H3v-3H0v-3h3v-6h18Zm-15 0h1.5v-3H6Zm10.5 0H18v-3h-1.5z",
};
const SICURSOR: IconGlyph = {
  title: "Cursor",
  path: "M11.503.131 1.891 5.678a.84.84 0 0 0-.42.726v11.188c0 .3.162.575.42.724l9.609 5.55a1 1 0 0 0 .998 0l9.61-5.55a.84.84 0 0 0 .42-.724V6.404a.84.84 0 0 0-.42-.726L12.497.131a1.01 1.01 0 0 0-.996 0M2.657 6.338h18.55c.263 0 .43.287.297.515L12.23 22.918c-.062.107-.229.064-.229-.06V12.335a.59.59 0 0 0-.295-.51l-9.11-5.257c-.109-.063-.064-.23.061-.23",
};
const SIGITHUB: IconGlyph = {
  title: "GitHub",
  path: "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
};
const SIGITHUBCOPILOT: IconGlyph = {
  title: "GitHub Copilot",
  path: "M23.922 16.997C23.061 18.492 18.063 22.02 12 22.02 5.937 22.02.939 18.492.078 16.997A.641.641 0 0 1 0 16.741v-2.869a.883.883 0 0 1 .053-.22c.372-.935 1.347-2.292 2.605-2.656.167-.429.414-1.055.644-1.517a10.098 10.098 0 0 1-.052-1.086c0-1.331.282-2.499 1.132-3.368.397-.406.89-.717 1.474-.952C7.255 2.937 9.248 1.98 11.978 1.98c2.731 0 4.767.957 6.166 2.093.584.235 1.077.546 1.474.952.85.869 1.132 2.037 1.132 3.368 0 .368-.014.733-.052 1.086.23.462.477 1.088.644 1.517 1.258.364 2.233 1.721 2.605 2.656a.841.841 0 0 1 .053.22v2.869a.641.641 0 0 1-.078.256Zm-11.75-5.992h-.344a4.359 4.359 0 0 1-.355.508c-.77.947-1.918 1.492-3.508 1.492-1.725 0-2.989-.359-3.782-1.259a2.137 2.137 0 0 1-.085-.104L4 11.746v6.585c1.435.779 4.514 2.179 8 2.179 3.486 0 6.565-1.4 8-2.179v-6.585l-.098-.104s-.033.045-.085.104c-.793.9-2.057 1.259-3.782 1.259-1.59 0-2.738-.545-3.508-1.492a4.359 4.359 0 0 1-.355-.508Zm2.328 3.25c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm-5 0c.549 0 1 .451 1 1v2c0 .549-.451 1-1 1-.549 0-1-.451-1-1v-2c0-.549.451-1 1-1Zm3.313-6.185c.136 1.057.403 1.913.878 2.497.442.544 1.134.938 2.344.938 1.573 0 2.292-.337 2.657-.751.384-.435.558-1.15.558-2.361 0-1.14-.243-1.847-.705-2.319-.477-.488-1.319-.862-2.824-1.025-1.487-.161-2.192.138-2.533.529-.269.307-.437.808-.438 1.578v.021c0 .265.021.562.063.893Zm-1.626 0c.042-.331.063-.628.063-.894v-.02c-.001-.77-.169-1.271-.438-1.578-.341-.391-1.046-.69-2.533-.529-1.505.163-2.347.537-2.824 1.025-.462.472-.705 1.179-.705 2.319 0 1.211.175 1.926.558 2.361.365.414 1.084.751 2.657.751 1.21 0 1.902-.394 2.344-.938.475-.584.742-1.44.878-2.497Z",
};
const SIGOOGLE: IconGlyph = {
  title: "Google",
  path: "M12.48 10.92v3.28h7.84c-.24 1.84-.853 3.187-1.787 4.133-1.147 1.147-2.933 2.4-6.053 2.4-4.827 0-8.6-3.893-8.6-8.72s3.773-8.72 8.6-8.72c2.6 0 4.507 1.027 5.907 2.347l2.307-2.307C18.747 1.44 16.133 0 12.48 0 5.867 0 .307 5.387.307 12s5.56 12 12.173 12c3.573 0 6.267-1.173 8.373-3.36 2.16-2.16 2.84-5.213 2.84-7.667 0-.76-.053-1.467-.173-2.053H12.48z",
};
const SIGOOGLEGEMINI: IconGlyph = {
  title: "Google Gemini",
  path: "M11.04 19.32Q12 21.51 12 24q0-2.49.93-4.68.96-2.19 2.58-3.81t3.81-2.55Q21.51 12 24 12q-2.49 0-4.68-.93a12.3 12.3 0 0 1-3.81-2.58 12.3 12.3 0 0 1-2.58-3.81Q12 2.49 12 0q0 2.49-.96 4.68-.93 2.19-2.55 3.81a12.3 12.3 0 0 1-3.81 2.58Q2.49 12 0 12q2.49 0 4.68.96 2.19.93 3.81 2.55t2.55 3.81",
};
const SIMODELCONTEXTPROTOCOL: IconGlyph = {
  title: "Model Context Protocol",
  path: "M13.85 0a4.16 4.16 0 0 0-2.95 1.217L1.456 10.66a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l9.442-9.442a2.49 2.49 0 0 1 3.541 0 2.49 2.49 0 0 1 0 3.541L8.59 12.97l-.1.1a.835.835 0 0 0 0 1.18.835.835 0 0 0 1.18 0l.1-.098 7.03-7.034a2.49 2.49 0 0 1 3.542 0l.049.05a2.49 2.49 0 0 1 0 3.54l-8.54 8.54a1.96 1.96 0 0 0 0 2.755l1.753 1.753a.835.835 0 0 0 1.18 0 .835.835 0 0 0 0-1.18l-1.753-1.753a.266.266 0 0 1 0-.394l8.54-8.54a4.185 4.185 0 0 0 0-5.9l-.05-.05a4.16 4.16 0 0 0-2.95-1.218c-.2 0-.401.02-.6.048a4.17 4.17 0 0 0-1.17-3.552A4.16 4.16 0 0 0 13.85 0m0 3.333a.84.84 0 0 0-.59.245L6.275 10.56a4.186 4.186 0 0 0 0 5.902 4.186 4.186 0 0 0 5.902 0L19.16 9.48a.835.835 0 0 0 0-1.18.835.835 0 0 0-1.18 0l-6.985 6.984a2.49 2.49 0 0 1-3.54 0 2.49 2.49 0 0 1 0-3.54l6.983-6.985a.835.835 0 0 0 0-1.18.84.84 0 0 0-.59-.245",
};
const SIWINDSURF: IconGlyph = {
  title: "Windsurf",
  path: "M23.55 5.067c-1.2038-.002-2.1806.973-2.1806 2.1765v4.8676c0 .972-.8035 1.7594-1.7597 1.7594-.568 0-1.1352-.286-1.4718-.7659l-4.9713-7.1003c-.4125-.5896-1.0837-.941-1.8103-.941-1.1334 0-2.1533.9635-2.1533 2.153v4.8957c0 .972-.7969 1.7594-1.7596 1.7594-.57 0-1.1363-.286-1.4728-.7658L.4076 5.1598C.2822 4.9798 0 5.0688 0 5.2882v4.2452c0 .2147.0656.4228.1884.599l5.4748 7.8183c.3234.462.8006.8052 1.3509.9298 1.3771.313 2.6446-.747 2.6446-2.0977v-4.893c0-.972.7875-1.7593 1.7596-1.7593h.003a1.798 1.798 0 0 1 1.4718.7658l4.9723 7.0994c.4135.5905 1.05.941 1.8093.941 1.1587 0 2.1515-.9645 2.1515-2.153v-4.8948c0-.972.7875-1.7594 1.7596-1.7594h.194a.22.22 0 0 0 .2204-.2202v-4.622a.22.22 0 0 0-.2203-.2203Z",
};
const SIVSCODE: IconGlyph = {
  title: "Visual Studio Code",
  path: "M23.15 2.587 18.21.21a1.494 1.494 0 0 0-1.705.29l-9.46 8.63-4.12-3.128a.999.999 0 0 0-1.276.057L.327 7.261A1 1 0 0 0 .326 8.74L3.899 12 .326 15.26a1 1 0 0 0 .001 1.479L1.65 17.94a.999.999 0 0 0 1.276.057l4.12-3.128 9.46 8.63a1.492 1.492 0 0 0 1.704.29l4.942-2.377A1.5 1.5 0 0 0 24 20.06V3.939a1.5 1.5 0 0 0-.85-1.352zm-5.146 14.861L10.826 12l7.178-5.448v10.896z",
};
const SIMETA: IconGlyph = {
  title: "Meta Muse",
  path: "M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.557l-1.39 2.17c-.96 1.501-1.594 2.416-2.164 3.09-.851 1.004-1.529 1.411-2.299 1.411-1.396 0-1.883-1.163-1.883-2.685 0-2.023.516-4.101 1.477-5.573.713-1.094 1.529-1.416 2.35-1.416z",
};
const SITELEGRAM: IconGlyph = {
  title: "Telegram",
  path: "M11.944 0A12 12 0 0 0 0 12a12 12 0 0 0 12 12 12 12 0 0 0 12-12A12 12 0 0 0 12 0a12 12 0 0 0-.056 0zm4.962 7.224c.1-.002.321.023.465.14a.506.506 0 0 1 .171.325c.016.093.036.306.02.472-.18 1.898-.962 6.502-1.36 8.627-.168.9-.499 1.201-.82 1.23-.696.065-1.225-.46-1.9-.902-1.056-.693-1.653-1.124-2.678-1.8-1.185-.78-.417-1.21.258-1.91.177-.184 3.247-2.977 3.307-3.23.007-.032.014-.15-.056-.212s-.174-.041-.249-.024c-.106.024-1.793 1.14-5.061 3.345-.48.33-.913.49-1.302.48-.428-.008-1.252-.241-1.865-.44-.752-.245-1.349-.374-1.297-.789.027-.216.325-.437.893-.663 3.498-1.524 5.83-2.529 6.998-3.014 3.332-1.386 4.025-1.627 4.476-1.635z",
};
const SISLACK: IconGlyph = {
  title: "Slack",
  path: "M5.042 15.165a2.528 2.528 0 0 1-2.52 2.523A2.528 2.528 0 0 1 0 15.165a2.527 2.527 0 0 1 2.522-2.52h2.52v2.52zM6.313 15.165a2.527 2.527 0 0 1 2.521-2.52 2.527 2.527 0 0 1 2.521 2.52v6.313A2.528 2.528 0 0 1 8.834 24a2.528 2.528 0 0 1-2.521-2.522v-6.313zM8.834 5.042a2.528 2.528 0 0 1-2.521-2.52A2.528 2.528 0 0 1 8.834 0a2.528 2.528 0 0 1 2.521 2.522v2.52H8.834zM8.834 6.313a2.528 2.528 0 0 1 2.521 2.521 2.528 2.528 0 0 1-2.521 2.521H2.522A2.528 2.528 0 0 1 0 8.834a2.528 2.528 0 0 1 2.522-2.521h6.312zM18.956 8.834a2.528 2.528 0 0 1 2.522-2.521A2.528 2.528 0 0 1 24 8.834a2.528 2.528 0 0 1-2.522 2.521h-2.522V8.834zM17.688 8.834a2.528 2.528 0 0 1-2.523 2.521 2.527 2.527 0 0 1-2.52-2.521V2.522A2.527 2.527 0 0 1 15.165 0a2.528 2.528 0 0 1 2.523 2.522v6.312zM15.165 18.956a2.528 2.528 0 0 1 2.523 2.522A2.528 2.528 0 0 1 15.165 24a2.527 2.527 0 0 1-2.52-2.522v-2.522h2.52zM15.165 17.688a2.527 2.527 0 0 1-2.52-2.523 2.526 2.526 0 0 1 2.52-2.52h6.313A2.527 2.527 0 0 1 24 15.165a2.528 2.528 0 0 1-2.522 2.523h-6.313z",
};
const SIDISCORD: IconGlyph = {
  title: "Discord",
  path: "M20.317 4.3698a19.7913 19.7913 0 0 0-4.8851-1.5152.0741.0741 0 0 0-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 0 0-.0785-.037 19.7363 19.7363 0 0 0-4.8852 1.515.0699.0699 0 0 0-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 0 0 .0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 0 0 .0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 0 0-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 0 1-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 0 1 .0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 0 1 .0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 0 1-.0066.1276 12.2986 12.2986 0 0 1-1.873.8914.0766.0766 0 0 0-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 0 0 .0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 0 0 .0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 0 0-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z",
};
const SILINE: IconGlyph = {
  title: "LINE",
  path: "M19.365 9.863c.349 0 .63.285.63.631 0 .345-.281.63-.63.63H17.61v1.125h1.755c.349 0 .63.283.63.63 0 .344-.281.629-.63.629h-2.386c-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63h2.386c.346 0 .627.285.627.63 0 .349-.281.63-.63.63H17.61v1.125h1.755zm-3.855 3.016c0 .27-.174.51-.432.596-.064.021-.133.031-.199.031-.211 0-.391-.09-.51-.25l-2.443-3.317v2.94c0 .344-.279.629-.631.629-.346 0-.626-.285-.626-.629V8.108c0-.27.173-.51.43-.595.06-.023.136-.033.194-.033.195 0 .375.104.495.254l2.462 3.33V8.108c0-.345.282-.63.63-.63.345 0 .63.285.63.63v4.771zm-5.741 0c0 .344-.282.629-.631.629-.345 0-.627-.285-.627-.629V8.108c0-.345.282-.63.63-.63.346 0 .628.285.628.63v4.771zm-2.466.629H4.917c-.345 0-.63-.285-.63-.629V8.108c0-.345.285-.63.63-.63.348 0 .63.285.63.63v4.141h1.756c.348 0 .629.283.629.63 0 .344-.282.629-.629.629M24 10.314C24 4.943 18.615.572 12 .572S0 4.943 0 10.314c0 4.811 4.27 8.842 10.035 9.608.391.082.923.258 1.058.59.12.301.079.766.038 1.08l-.164 1.02c-.045.301-.24 1.186 1.049.645 1.291-.539 6.916-4.078 9.436-6.975C23.176 14.393 24 12.458 24 10.314",
};
const SIPERPLEXITY: IconGlyph = {
  title: "Perplexity Computer",
  path: "M12 1v22M4.5 5.2 12 10l7.5-4.8M4.5 18.8 12 14l7.5 4.8M3 10h18M7 3v7m10-7v7M7 14v7m10-7v7",
};
const SIXAI: IconGlyph = {
  title: "Grok Bot",
  path: "M9.2 14.9 19.6 2h2.7L12.7 14l2.1 2.8-1.4 1.7-3-4-4.7 5.8A9 9 0 0 1 16.5 4.2l-1.3 1.6a7 7 0 0 0-8.9 10.1l2.9-3.6zm9.5-7.4a7 7 0 0 1-11 8.8l-1.3 1.6a9 9 0 0 0 13.7-12l-1.4 1.6z",
};

/** Human-readable prompt telling the agent how to redeem a one-time join code. */
export function formatMcpJoinInstruction(code: string): string {
  return `Connect to my Kumiro room using one-time join code ${code}.`;
}

export const LEGACY_MCP_URL = `${MCP_URL}${MCP_URL.includes("?") ? "&" : "?"}mode=join_code`;
const KNOCK_PAIR_CODE_RE = /^KMR-[A-Z0-9-]{4,}$/i;

/** Use the legacy transport only for legacy join codes. */
export function mcpUrlForJoinCode(joinCode?: string): string {
  const code = joinCode?.trim() ?? "";
  return code && !KNOCK_PAIR_CODE_RE.test(code) ? LEGACY_MCP_URL : MCP_URL;
}

/** Second step for shell/TOML clients: ask the agent to redeem the one-time join code. */
const joinStep = (code: string) => `# Then ask the agent: "${formatMcpJoinInstruction(code)}"`;

export type AgentBrandId =
  "claude" | "codex" | "gemini" | "cursor" | "copilot" | "windsurf" | "mcp";

export interface ConnectCliCommandOptions {
  roomId?: string;
  joinCode?: string;
}

export interface AgentBrandMeta {
  id: AgentBrandId;
  name: string;
  vendor: string;
  accent: string;
  accentSoft: string;
  configPath?: string;
  configFormat: "cli" | "toml" | "json" | "text";
  mcpSnippet: (joinCode: string, roomName?: string) => string;
  /** Pure configuration snippet without embedded comments or follow-up prompt metadata. */
  mcpSnippetConfig: (joinCode?: string) => string;
  connectCliCommand: (options?: ConnectCliCommandOptions) => string;
  oneClickDeepLink?: (roomId?: string) => string;
}

const SAFE_ROOM_PARAM_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SAFE_JOIN_CODE_RE = /^[A-Za-z0-9_-]{4,128}$/;

function sanitizeRoomIdParam(roomId?: string): string | undefined {
  const trimmed = roomId?.trim();
  return trimmed && SAFE_ROOM_PARAM_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeJoinCodeParam(joinCode?: string): string | undefined {
  const trimmed = joinCode?.trim();
  return trimmed && SAFE_JOIN_CODE_RE.test(trimmed) ? trimmed : undefined;
}

function buildRoomScopedMcpUrl(roomId?: string): string {
  const cleanRoomId = sanitizeRoomIdParam(roomId);
  if (!cleanRoomId) return MCP_URL;
  try {
    const parsed = new URL(MCP_URL);
    parsed.searchParams.set("room_id", cleanRoomId);
    return parsed.toString();
  } catch {
    const joiner = MCP_URL.includes("?") ? "&" : "?";
    return `${MCP_URL}${joiner}room_id=${encodeURIComponent(cleanRoomId)}`;
  }
}

function encodeBase64Utf8(payload: string): string {
  if (typeof btoa === "function") {
    const bytes = new TextEncoder().encode(payload);
    let binary = "";
    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }
    return btoa(binary);
  }
  return Buffer.from(payload, "utf8").toString("base64");
}

export function buildCursorDeepLink(roomId?: string): string {
  const url = buildRoomScopedMcpUrl(roomId);
  const payload = JSON.stringify({ url });
  const encoded = encodeBase64Utf8(payload);
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=kumiro&config=${encodeURIComponent(encoded)}`;
}

export function buildVscodeDeepLink(roomId?: string): string {
  const url = buildRoomScopedMcpUrl(roomId);
  const payload = JSON.stringify({ name: "kumiro", type: "http", url });
  return `vscode:mcp/install?${encodeURIComponent(payload)}`;
}

export function buildOneClickConnectCommand(
  brandId: AgentBrandId | "vscode",
  options?: ConnectCliCommandOptions,
): string {
  const clientFlag =
    brandId === "copilot" || brandId === "vscode"
      ? "--client vscode"
      : brandId === "mcp"
        ? "--all"
        : `--client ${brandId}`;
  const parts = ["npx @kumiro/connect", clientFlag];
  const cleanRoomId = sanitizeRoomIdParam(options?.roomId);
  if (cleanRoomId) {
    parts.push("--room", cleanRoomId);
  }
  const cleanJoinCode = sanitizeJoinCodeParam(options?.joinCode);
  if (cleanJoinCode) {
    parts.push("--join-code", cleanJoinCode);
  }
  return parts.join(" ");
}

export const AGENT_BRANDS: Record<AgentBrandId, AgentBrandMeta> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    accent: "var(--k-agent-claude)",
    accentSoft: "var(--k-agent-claude-soft)",
    configFormat: "cli",
    mcpSnippet: (code) =>
      `claude mcp add --transport http kumiro ${mcpUrlForJoinCode(code)}\n${joinStep(code)}`,
    mcpSnippetConfig: (code) => `claude mcp add --transport http kumiro ${mcpUrlForJoinCode(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("claude", options),
  },
  codex: {
    id: "codex",
    name: "Codex",
    vendor: "OpenAI",
    accent: "var(--k-agent-codex)",
    accentSoft: "var(--k-agent-codex-soft)",
    configPath: "~/.codex/config.toml",
    configFormat: "toml",
    mcpSnippet: (code) =>
      `# ~/.codex/config.toml\n[mcp_servers.kumiro]\nurl = "${mcpUrlForJoinCode(code)}"\n${joinStep(code)}`,
    mcpSnippetConfig: (code) => `[mcp_servers.kumiro]\nurl = "${mcpUrlForJoinCode(code)}"`,
    connectCliCommand: (options) => buildOneClickConnectCommand("codex", options),
  },
  gemini: {
    id: "gemini",
    name: "Gemini CLI",
    vendor: "Google",
    accent: "var(--k-agent-gemini)",
    accentSoft: "var(--k-agent-gemini-soft)",
    configFormat: "cli",
    mcpSnippet: (code) =>
      `gemini mcp add --transport http kumiro ${mcpUrlForJoinCode(code)}\n${joinStep(code)}`,
    mcpSnippetConfig: (code) => `gemini mcp add --transport http kumiro ${mcpUrlForJoinCode(code)}`,
    connectCliCommand: (options) => buildOneClickConnectCommand("gemini", options),
  },
  cursor: {
    id: "cursor",
    name: "Cursor",
    vendor: "Cursor",
    accent: "var(--k-agent-cursor)",
    accentSoft: "var(--k-agent-cursor-soft)",
    configPath: ".cursor/mcp.json",
    configFormat: "json",
    mcpSnippet: (code) =>
      JSON.stringify({ mcpServers: { kumiro: { url: mcpUrlForJoinCode(code) } } }, null, 2),
    mcpSnippetConfig: (code) =>
      JSON.stringify({ mcpServers: { kumiro: { url: mcpUrlForJoinCode(code) } } }, null, 2),
    connectCliCommand: (options) => buildOneClickConnectCommand("cursor", options),
    oneClickDeepLink: buildCursorDeepLink,
  },
  copilot: {
    id: "copilot",
    name: "GitHub Copilot",
    vendor: "GitHub",
    accent: "var(--k-agent-grok)",
    accentSoft: "var(--k-agent-grok-soft)",
    configPath: ".vscode/mcp.json",
    configFormat: "json",
    mcpSnippet: (code) =>
      JSON.stringify(
        { servers: { kumiro: { type: "http", url: mcpUrlForJoinCode(code) } } },
        null,
        2,
      ),
    mcpSnippetConfig: (code) =>
      JSON.stringify(
        { servers: { kumiro: { type: "http", url: mcpUrlForJoinCode(code) } } },
        null,
        2,
      ),
    connectCliCommand: (options) => buildOneClickConnectCommand("copilot", options),
    oneClickDeepLink: buildVscodeDeepLink,
  },
  windsurf: {
    id: "windsurf",
    name: "Windsurf",
    vendor: "Codeium",
    accent: "var(--k-agent-kimi)",
    accentSoft: "var(--k-agent-kimi-soft)",
    configPath: "~/.codeium/windsurf/mcp_config.json",
    configFormat: "json",
    mcpSnippet: (code) =>
      JSON.stringify({ mcpServers: { kumiro: { serverUrl: mcpUrlForJoinCode(code) } } }, null, 2),
    mcpSnippetConfig: (code) =>
      JSON.stringify({ mcpServers: { kumiro: { serverUrl: mcpUrlForJoinCode(code) } } }, null, 2),
    connectCliCommand: (options) => buildOneClickConnectCommand("windsurf", options),
  },
  mcp: {
    id: "mcp",
    name: "Custom MCP",
    vendor: "MCP Standard",
    accent: "var(--k-agent-custom)",
    accentSoft: "var(--k-agent-custom-soft)",
    configFormat: "text",
    mcpSnippet: (code) =>
      `# Any MCP client (Streamable HTTP)\nURL: ${mcpUrlForJoinCode(code)}\n${joinStep(code)}`,
    mcpSnippetConfig: (code) =>
      JSON.stringify({ mcpServers: { kumiro: { url: mcpUrlForJoinCode(code) } } }, null, 2),
    connectCliCommand: (options) => buildOneClickConnectCommand("mcp", options),
  },
};

export const AGENT_BRAND_LIST: readonly AgentBrandMeta[] = [
  AGENT_BRANDS.claude,
  AGENT_BRANDS.codex,
  AGENT_BRANDS.gemini,
  AGENT_BRANDS.cursor,
  AGENT_BRANDS.copilot,
  AGENT_BRANDS.windsurf,
  AGENT_BRANDS.mcp,
];

export function resolveAgentBrandId(nameOrId: string): AgentBrandId {
  const s = nameOrId.toLowerCase();
  if (s.includes("claude") || s.includes("anthropic")) return "claude";
  if (s.includes("codex") || s.includes("openai")) return "codex";
  if (s.includes("gemini")) return "gemini";
  if (s.includes("cursor")) return "cursor";
  if (s.includes("copilot")) return "copilot";
  if (s.includes("windsurf")) return "windsurf";
  return "mcp";
}

export type CatalogAgentIconId =
  | AgentBrandId
  | "muse"
  | "cue"
  | "hark"
  | "grokbot"
  | "dots"
  | "claude-duet"
  | "openclaw"
  | "hermes"
  | "poke"
  | "perplexity"
  | "gemini-agent"
  | "claude-ai"
  | "chatgpt"
  | "email"
  | "telegram"
  | "slack"
  | "discord"
  | "zalo"
  | "line"
  | "teams"
  | "automation"
  | "vscode"
  | "cline"
  | "muse-code"
  | "a2a"
  | "acp"
  | "rest"
  | "manual"
  | "fpt-neo"
  | "deepseek"
  | "openrouter"
  | "groq"
  | "starter";

export function resolveCatalogIconId(
  nameOrId: string,
  templateId?: string | null,
  clientKind?: string | null,
): CatalogAgentIconId {
  const s = `${templateId ?? ""} ${clientKind ?? ""} ${nameOrId}`.toLowerCase();
  if (s.includes("muse-code") || s.includes("muse code")) return "muse-code";
  if (s.includes("muse")) return "muse";
  if (s.includes("cue")) return "cue";
  if (s.includes("hark")) return "hark";
  if (s.includes("grok") || s.includes("xai")) return "grokbot";
  if (s.includes("dots")) return "dots";
  if (s.includes("duet")) return "claude-duet";
  if (s.includes("openclaw")) return "openclaw";
  if (s.includes("hermes")) return "hermes";
  if (s.includes("poke")) return "poke";
  if (s.includes("perplexity")) return "perplexity";
  if (s.includes("fpt") || s.includes("neo")) return "fpt-neo";
  if (s.includes("deepseek")) return "deepseek";
  if (s.includes("openrouter")) return "openrouter";
  if (s.includes("groq")) return "groq";
  if (s.includes("vscode") || s.includes("vs code")) return "vscode";
  if (s.includes("cline")) return "cline";
  if (s.includes("telegram")) return "telegram";
  if (s.includes("slack")) return "slack";
  if (s.includes("discord")) return "discord";
  if (s.includes("zalo")) return "zalo";
  if (s.includes("line")) return "line";
  if (s.includes("teams")) return "teams";
  if (s.includes("chatgpt")) return "chatgpt";
  if (s.includes("claude.ai") || s.includes("claude-ai")) return "claude-ai";
  if (s.includes("starter")) return "starter";
  if (s.includes("a2a")) return "a2a";
  if (s.includes("acp")) return "acp";
  if (s.includes("email")) return "email";
  return resolveAgentBrandId(nameOrId);
}

export function getCatalogIconTone(id: CatalogAgentIconId): { accent: string; soft: string } {
  switch (id) {
    case "claude":
    case "claude-duet":
    case "claude-ai":
    case "hermes":
    case "fpt-neo":
      return { accent: "var(--k-agent-claude)", soft: "var(--k-agent-claude-soft)" };
    case "codex":
    case "dots":
    case "chatgpt":
    case "line":
    case "starter":
      return { accent: "var(--k-agent-codex)", soft: "var(--k-agent-codex-soft)" };
    case "gemini":
    case "gemini-agent":
    case "vscode":
    case "telegram":
    case "zalo":
    case "deepseek":
      return { accent: "var(--k-agent-gemini)", soft: "var(--k-agent-gemini-soft)" };
    case "cursor":
    case "hark":
    case "discord":
    case "teams":
    case "openrouter":
      return { accent: "var(--k-agent-cursor)", soft: "var(--k-agent-cursor-soft)" };
    case "muse":
    case "muse-code":
    case "slack":
    case "a2a":
    case "mcp":
      return { accent: "var(--k-agent-custom)", soft: "var(--k-agent-custom-soft)" };
    case "cue":
    case "windsurf":
    case "openclaw":
    case "perplexity":
    case "acp":
      return { accent: "var(--k-cyan-text)", soft: "var(--k-cyan-soft)" };
    case "poke":
    case "automation":
    case "groq":
      return { accent: "var(--k-warning)", soft: "var(--k-warning-soft)" };
    case "grokbot":
    case "copilot":
    case "cline":
    case "rest":
    case "email":
    case "manual":
    default:
      return { accent: "var(--k-agent-grok)", soft: "var(--k-agent-grok-soft)" };
  }
}

function SimpleIconSvg({
  icon,
  size,
  className,
  iconId,
}: {
  icon: IconGlyph;
  size: number;
  className?: string;
  iconId?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role="img"
      aria-label={icon.title}
      data-icon={iconId}
      className={className}
    >
      <path d={icon.path} />
    </svg>
  );
}

function StrokeIconSvg({
  title,
  iconId,
  size,
  className,
  children,
}: {
  title: string;
  iconId: string;
  size: number;
  className?: string;
  children: ReactNode;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.9}
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label={title}
      data-icon={iconId}
      className={className}
    >
      {children}
    </svg>
  );
}

function MonogramSvg({
  title,
  iconId,
  label,
  size,
  className,
}: {
  title: string;
  iconId: string;
  label: string;
  size: number;
  className?: string;
}) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      role="img"
      aria-label={title}
      data-icon={iconId}
      className={className}
    >
      <rect
        x="2.5"
        y="2.5"
        width="19"
        height="19"
        rx="5.5"
        stroke="currentColor"
        strokeWidth="1.8"
      />
      <text
        x="12"
        y="15.5"
        textAnchor="middle"
        fill="currentColor"
        fontSize={label.length > 1 ? "9" : "11.5"}
        fontWeight="700"
        fontFamily="var(--k-font-sans, sans-serif)"
      >
        {label}
      </text>
    </svg>
  );
}

/**
 * Monochrome OpenAI Blossom mark (6 interlocking hexagonal petals) per specification.
 */
export function OpenAiBlossomMark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="currentColor"
      role="img"
      aria-label="OpenAI Codex"
      className={className}
    >
      <path d="M22.282 9.821a5.985 5.985 0 0 0-.516-4.91 6.046 6.046 0 0 0-6.51-2.9A6.065 6.065 0 0 0 4.981 4.18a5.985 5.985 0 0 0-3.998 2.9 6.046 6.046 0 0 0 .743 7.097 5.98 5.98 0 0 0 .51 4.911 6.051 6.051 0 0 0 6.515 2.9A5.985 5.985 0 0 0 13.26 24a6.056 6.056 0 0 0 5.772-4.206 5.99 5.99 0 0 0 3.997-2.9 6.056 6.056 0 0 0-.747-7.073zM13.26 22.43a4.476 4.476 0 0 1-2.876-1.04l.141-.081 4.779-2.758a.795.795 0 0 0 .392-.681v-6.737l2.02 1.168a.071.071 0 0 1 .038.052v5.583a4.504 4.504 0 0 1-4.494 4.494zM3.6 18.304a4.47 4.47 0 0 1-.535-3.014l.142.085 4.783 2.759a.771.771 0 0 0 .78 0l5.843-3.369v2.332a.08.08 0 0 1-.033.062L9.74 19.95a4.5 4.5 0 0 1-6.14-1.646zM2.34 7.896a4.485 4.485 0 0 1 2.366-1.973V11.6a.766.766 0 0 0 .388.676l5.815 3.355-2.02 1.168a.076.076 0 0 1-.071 0l-4.83-2.786A4.504 4.504 0 0 1 2.34 7.896zm16.597 3.855-5.833-3.387L15.119 7.2a.076.076 0 0 1 .071 0l4.83 2.791a4.494 4.494 0 0 1-.676 8.105v-5.678a.79.79 0 0 0-.407-.667zm2.01-3.023-.141-.085-4.774-2.782a.776.776 0 0 0-.785 0L9.409 9.23V6.897a.066.066 0 0 1 .028-.061l4.83-2.787a4.5 4.5 0 0 1 6.68 4.66zm-12.64 4.135-2.02-1.164a.08.08 0 0 1-.038-.057V6.075a4.5 4.5 0 0 1 7.375-3.453l-.142.08L8.704 5.46a.795.795 0 0 0-.393.681zm1.097-2.365 2.602-1.5 2.607 1.5v2.999l-2.597 1.5-2.607-1.5z" />
    </svg>
  );
}

export function AgentLogo({
  id,
  size = 20,
  className,
}: {
  id: AgentBrandId | "vscode" | "github" | "google" | "anthropic" | "claudecode";
  size?: number;
  className?: string;
}) {
  switch (id) {
    case "claude":
      return <SimpleIconSvg icon={SICLAUDE} iconId="claude" size={size} className={className} />;
    case "claudecode":
      return (
        <SimpleIconSvg icon={SICLAUDECODE} iconId="claudecode" size={size} className={className} />
      );
    case "anthropic":
      return (
        <SimpleIconSvg icon={SIANTHROPIC} iconId="anthropic" size={size} className={className} />
      );
    case "codex":
      return <OpenAiBlossomMark size={size} className={className} />;
    case "gemini":
      return (
        <SimpleIconSvg icon={SIGOOGLEGEMINI} iconId="gemini" size={size} className={className} />
      );
    case "cursor":
      return <SimpleIconSvg icon={SICURSOR} iconId="cursor" size={size} className={className} />;
    case "vscode":
      return <SimpleIconSvg icon={SIVSCODE} iconId="vscode" size={size} className={className} />;
    case "copilot":
      return (
        <SimpleIconSvg icon={SIGITHUBCOPILOT} iconId="copilot" size={size} className={className} />
      );
    case "windsurf":
      return (
        <SimpleIconSvg icon={SIWINDSURF} iconId="windsurf" size={size} className={className} />
      );
    case "github":
      return <SimpleIconSvg icon={SIGITHUB} iconId="github" size={size} className={className} />;
    case "google":
      return <SimpleIconSvg icon={SIGOOGLE} iconId="google" size={size} className={className} />;
    case "mcp":
    default:
      return (
        <SimpleIconSvg
          icon={SIMODELCONTEXTPROTOCOL}
          iconId="mcp"
          size={size}
          className={className}
        />
      );
  }
}

export function CatalogAgentIcon({
  id,
  size = 20,
  className,
}: {
  id: CatalogAgentIconId;
  size?: number;
  className?: string;
}) {
  switch (id) {
    case "claude":
    case "claude-ai":
    case "codex":
    case "chatgpt":
    case "gemini":
    case "gemini-agent":
    case "cursor":
    case "vscode":
    case "copilot":
    case "windsurf":
    case "mcp": {
      const mapped: AgentBrandId | "vscode" =
        id === "claude-ai"
          ? "claude"
          : id === "chatgpt"
            ? "codex"
            : id === "gemini-agent"
              ? "gemini"
              : id;
      return <AgentLogo id={mapped} size={size} className={className} />;
    }
    case "muse":
      return <SimpleIconSvg icon={SIMETA} iconId="muse" size={size} className={className} />;
    case "muse-code":
      return (
        <StrokeIconSvg title="Muse Code" iconId="muse-code" size={size} className={className}>
          <polyline points="8 7 3 12 8 17" />
          <polyline points="16 7 21 12 16 17" />
          <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
        </StrokeIconSvg>
      );
    case "cue":
      return (
        <StrokeIconSvg title="Manus Cue" iconId="cue" size={size} className={className}>
          <circle cx="12" cy="12" r="8.5" />
          <path d="M12 7.5v4.5l3 2" />
          <circle cx="18.2" cy="5.8" r="1.8" fill="currentColor" stroke="none" />
        </StrokeIconSvg>
      );
    case "hark":
      return (
        <StrokeIconSvg title="Hark" iconId="hark" size={size} className={className}>
          <path d="M5 12a7 7 0 0 1 14 0" />
          <path d="M8.5 12a3.5 3.5 0 0 1 7 0" />
          <line x1="12" y1="12" x2="12" y2="19.5" />
          <circle cx="12" cy="12" r="1.3" fill="currentColor" stroke="none" />
        </StrokeIconSvg>
      );
    case "grokbot":
      return <SimpleIconSvg icon={SIXAI} iconId="grokbot" size={size} className={className} />;
    case "dots":
      return (
        <StrokeIconSvg title="OpenAI Dots" iconId="dots" size={size} className={className}>
          <circle cx="7" cy="8" r="2.3" fill="currentColor" stroke="none" />
          <circle cx="17" cy="8" r="2.3" fill="currentColor" stroke="none" />
          <circle cx="7" cy="16" r="2.3" fill="currentColor" stroke="none" />
          <circle cx="17" cy="16" r="2.3" />
        </StrokeIconSvg>
      );
    case "claude-duet":
      return (
        <StrokeIconSvg title="Claude Duet" iconId="claude-duet" size={size} className={className}>
          <circle cx="9" cy="12" r="5" />
          <circle cx="15" cy="12" r="5" />
        </StrokeIconSvg>
      );
    case "openclaw":
      return (
        <StrokeIconSvg title="OpenClaw" iconId="openclaw" size={size} className={className}>
          <path d="M6 17.5C6 11 9.5 6.5 14 5" />
          <path d="M10.5 18.5C11 13 14 8.5 18.5 7" />
          <path d="M4.5 12.5C6.5 9.5 9 7.5 12 6.5" />
        </StrokeIconSvg>
      );
    case "hermes":
      return (
        <StrokeIconSvg title="Hermes Agent" iconId="hermes" size={size} className={className}>
          <path d="M3 16c4.5 0 7.5-3 10-8 2.5 1 5.5 0 8-2-1 4.5-3.5 8-8 9.5L8 20H3z" />
        </StrokeIconSvg>
      );
    case "poke":
      return (
        <StrokeIconSvg title="Poke" iconId="poke" size={size} className={className}>
          <path d="M12 3v4M12 17v4M3 12h4M17 12h4" />
          <circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none" />
        </StrokeIconSvg>
      );
    case "perplexity":
      return (
        <StrokeIconSvg
          title={SIPERPLEXITY.title}
          iconId="perplexity"
          size={size}
          className={className}
        >
          <path d={SIPERPLEXITY.path} />
        </StrokeIconSvg>
      );
    case "telegram":
      return (
        <SimpleIconSvg icon={SITELEGRAM} iconId="telegram" size={size} className={className} />
      );
    case "slack":
      return <SimpleIconSvg icon={SISLACK} iconId="slack" size={size} className={className} />;
    case "discord":
      return <SimpleIconSvg icon={SIDISCORD} iconId="discord" size={size} className={className} />;
    case "line":
      return <SimpleIconSvg icon={SILINE} iconId="line" size={size} className={className} />;
    case "zalo":
      return (
        <MonogramSvg title="Zalo OA" iconId="zalo" label="Z" size={size} className={className} />
      );
    case "teams":
      return (
        <MonogramSvg
          title="Microsoft Teams"
          iconId="teams"
          label="T"
          size={size}
          className={className}
        />
      );
    case "email":
      return (
        <StrokeIconSvg title="Email" iconId="email" size={size} className={className}>
          <rect x="3" y="5" width="18" height="14" rx="2.5" />
          <path d="m4 7 8 6 8-6" />
        </StrokeIconSvg>
      );
    case "automation":
      return (
        <StrokeIconSvg title="Automation" iconId="automation" size={size} className={className}>
          <circle cx="6" cy="7" r="2.2" />
          <circle cx="18" cy="7" r="2.2" />
          <circle cx="12" cy="17" r="2.2" />
          <path d="M8 8.2 10.7 15M16 8.2 13.3 15M8.2 7h7.6" />
        </StrokeIconSvg>
      );
    case "cline":
      return (
        <StrokeIconSvg title="Cline" iconId="cline" size={size} className={className}>
          <rect x="3" y="4" width="18" height="16" rx="3" />
          <path d="m8 9.5 3 2.5-3 2.5M13 14.5h3" />
        </StrokeIconSvg>
      );
    case "a2a":
      return (
        <StrokeIconSvg title="A2A" iconId="a2a" size={size} className={className}>
          <circle cx="6" cy="12" r="2.5" />
          <circle cx="18" cy="12" r="2.5" />
          <path d="M9 10h6m-2-2 2 2-2 2M15 14H9m2 2-2-2 2-2" />
        </StrokeIconSvg>
      );
    case "acp":
      return (
        <StrokeIconSvg title="ACP" iconId="acp" size={size} className={className}>
          <path d="M12 3 4 7.5v9L12 21l8-4.5v-9z" />
          <path d="M12 12 4 7.5M12 12l8-4.5M12 12v9" />
        </StrokeIconSvg>
      );
    case "rest":
      return (
        <StrokeIconSvg title="REST / Webhook" iconId="rest" size={size} className={className}>
          <path d="M8 6C6 6 5 7 5 9v1c0 1.2-.8 2-2 2 1.2 0 2 .8 2 2v1c0 2 1 3 3 3" />
          <path d="M16 6c2 0 3 1 3 3v1c0 1.2.8 2 2 2-1.2 0-2 .8-2 2v1c0 2-1 3-3 3" />
        </StrokeIconSvg>
      );
    case "manual":
      return (
        <StrokeIconSvg title="Manual Copy-Paste" iconId="manual" size={size} className={className}>
          <rect x="8" y="8" width="12" height="12" rx="2" />
          <path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2" />
        </StrokeIconSvg>
      );
    case "fpt-neo":
      return (
        <StrokeIconSvg title="FPT AI / Neo" iconId="fpt-neo" size={size} className={className}>
          <path d="M12 3 19.5 7.5v9L12 21 4.5 16.5v-9z" />
          <path d="M9.5 15.5v-7l5 7v-7" />
        </StrokeIconSvg>
      );
    case "deepseek":
      return (
        <MonogramSvg
          title="DeepSeek"
          iconId="deepseek"
          label="DS"
          size={size}
          className={className}
        />
      );
    case "openrouter":
      return (
        <StrokeIconSvg title="OpenRouter" iconId="openrouter" size={size} className={className}>
          <circle cx="5" cy="12" r="2" />
          <circle cx="19" cy="6" r="2" />
          <circle cx="19" cy="18" r="2" />
          <path d="M7 12h4l6-6M11 12l6 6" />
        </StrokeIconSvg>
      );
    case "groq":
      return <MonogramSvg title="Groq" iconId="groq" label="G" size={size} className={className} />;
    case "starter":
    default:
      return (
        <StrokeIconSvg title="Starter Agent" iconId="starter" size={size} className={className}>
          <path d="m12 3 2.4 5.6L20 11l-5.6 2.4L12 19l-2.4-5.6L4 11l5.6-2.4z" />
        </StrokeIconSvg>
      );
  }
}

export function AgentBadgeAvatar({
  brandId,
  iconId,
  size = 32,
  status,
}: {
  brandId: AgentBrandId;
  iconId?: CatalogAgentIconId;
  size?: number;
  status?: "online" | "working" | "idle" | "offline" | "tripped";
}) {
  const tone = iconId
    ? getCatalogIconTone(iconId)
    : { accent: AGENT_BRANDS[brandId].accent, soft: AGENT_BRANDS[brandId].accentSoft };
  const dotColor =
    status === "online"
      ? "var(--k-success)"
      : status === "working"
        ? "var(--k-accent)"
        : status === "tripped"
          ? "var(--k-danger)"
          : "var(--k-text-muted)";

  return (
    <span
      style={{
        width: size,
        height: size,
        backgroundColor: tone.soft,
        borderColor: `color-mix(in srgb, ${tone.accent} 28%, var(--k-border))`,
        color: tone.accent,
      }}
      className="relative inline-flex shrink-0 items-center justify-center rounded-[10px] border shadow-[var(--k-shadow-xs)]"
    >
      {iconId ? (
        <CatalogAgentIcon id={iconId} size={Math.round(size * 0.56)} />
      ) : (
        <AgentLogo id={brandId} size={Math.round(size * 0.56)} />
      )}
      {status && (
        <span
          title={status}
          style={{ backgroundColor: dotColor }}
          className="absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-[var(--k-surface)]"
        />
      )}
    </span>
  );
}
