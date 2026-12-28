// 「ひな形から作る」で選べる物。項目名だけを並べた、秘密の値の欄を 1 つ入れる。
export const TEMPLATES: { name: string; icon: string; rows: string[] }[] = [
  { name: 'ログイン', icon: 'key-round', rows: ['URL', 'ID・メール', 'パスワード', '2段階認証', '復旧コード'] },
  { name: 'クレジットカード', icon: 'credit-card', rows: ['カード番号', '有効期限', 'セキュリティコード', '暗証番号', '名義'] },
  { name: '銀行口座', icon: 'landmark', rows: ['金融機関・支店', '口座種別・番号', '口座名義', 'ログインID', 'パスワード', '暗証番号'] },
  { name: 'Wi-Fi', icon: 'wifi', rows: ['ネットワーク名', 'パスワード', '管理画面URL', '管理パスワード'] },
  { name: '会員証・番号', icon: 'id-card', rows: ['会員番号', '暗証番号', '有効期限', 'URL', '登録メール'] },
];
export const templateText = (rows: string[]): string => `\`\`\`secret\n${rows.map((r) => `${r}: \n`).join('')}\`\`\`\n\n`;
