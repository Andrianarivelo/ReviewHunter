"""Entry point for the private Python interpreter in the browser's worker."""
import json

from doi_hunter_web import insight


def analyse(request):
    payload = json.loads(request)
    kind = payload['kind']
    records = insight.PaperSet(payload['papers'], payload['comparison'], payload['label'])
    operations = {
        'concepts': lambda: insight.concepts(records=records, focus=payload.get('focus')),
        'words': lambda: insight.words(records=records, source=payload['source']),
        'goals': lambda: insight.goals(records=records),
        'methods': lambda: insight.methods(records=records),
    }
    return json.dumps(operations[kind](), ensure_ascii=False)
