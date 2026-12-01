"""Convert MinerU 4.x PDF output to SpinA's page contract."""
import json
import os
import sys
from contextlib import redirect_stdout


def read_table(markup):
    from lxml import etree, html

    fragment = html.fragment_fromstring(markup, create_parent=True)
    for element in fragment.xpath('.//img | .//script | .//style'):
        element.drop_tree()
    tables = fragment.xpath('.//table')
    rows = []
    if len(tables) == 1:
        cells = [row.xpath('./td | ./th') for row in tables[0].xpath('.//tr')]
        # Merged cells need their original spans. Do not move a value or sample ID
        # into an adjacent row for the deterministic table reader.
        if not any(cell.get('rowspan', '1') != '1' or cell.get('colspan', '1') != '1'
                   for row in cells for cell in row):
            rows = [[' '.join(cell.text_content().split()) or None for cell in row] for row in cells]
            if len(rows) < 2 or not rows[0] or any(len(row) != len(rows[0]) for row in rows):
                rows = []
    return rows, etree.tostring(fragment, method='html', encoding='unicode')


def normalize_pages(page_indices, blocks, expected_count):
    if page_indices != list(range(expected_count)):
        raise ValueError('MinerU did not return all original PDF pages in order')
    pages = [{'number': index + 1, 'text_parts': [], 'layout_parts': [], 'tables': [],
              'extraction_method': 'mineru', 'warnings': []} for index in page_indices]
    annotation_keys = ('image_caption', 'image_footnote', 'chart_caption', 'chart_footnote',
                       'table_caption', 'table_footnote', 'list_items', 'code_caption', 'code_footnote')
    for block in blocks:
        index = block['page_idx']
        if type(index) is not int or not 0 <= index < expected_count:
            raise ValueError('MinerU block has an invalid PDF page index')
        page = pages[index]
        text = [block[key] for key in ('text', 'code_body') if block.get(key)]
        for key in annotation_keys:
            text.extend(block.get(key, []))
        page['text_parts'].extend(text)
        page['layout_parts'].extend(text)
        if block['type'] == 'table':
            markup = block.get('table_body')
            rows, layout = read_table(markup) if markup else ([], '')
            if layout:
                page['layout_parts'].append(layout)
            if rows:
                page['tables'].append({'bbox': block.get('bbox', []), 'rows': rows})
                page['text_parts'].append('\n'.join(' | '.join(cell or '' for cell in row) for row in rows))
            else:
                page['warnings'].append('MinerU 表格含合并单元格、不规则列或仅有图像，请对应布局和原页图核验。')
    for page in pages:
        page['text'] = '\n\n'.join(page.pop('text_parts'))
        layout = '\n\n'.join(page.pop('layout_parts'))
        if layout != page['text']:
            page['layout_text'] = layout
        if not page['text'] and not page['tables']:
            page['warnings'].append('MinerU 本页无可读文字或规则表格，请查看原始页。')
    return pages


def main(pdf):
    from mineru.parser import MinerUApiParser, parse
    from mineru.render import RenderFormat, render
    from pypdf import PdfReader

    count = len(PdfReader(pdf).pages)
    tier = os.environ.get('SPINA_MINERU_TIER', 'basic')
    endpoint = os.environ.get('SPINA_MINERU_URL', '').strip()
    if endpoint:
        result = MinerUApiParser(api_url=endpoint, api_key=os.environ.get('SPINA_MINERU_API_KEY', ''),
                                tier=tier, include_images=False).parse(pdf)
    else:
        result = parse(pdf, tier=tier)
    blocks = render(result.middle_json, RenderFormat.CONTENT_LIST)
    return normalize_pages([page.page_idx for page in result.pages], blocks, count)


if __name__ == '__main__':
    with redirect_stdout(sys.stderr):
        pages = main(sys.argv[1])
    print(json.dumps(pages, ensure_ascii=False))
