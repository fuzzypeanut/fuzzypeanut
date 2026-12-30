# Conformance of applications that work together

A declaration in a manifest does not prove behavior. These checks look at the behavior, for the interface `fp.mail.receiver` 1.0.0, in the application's own build. They need Python 3.11 or newer and the packages of [requirements.lock](../../conformance/requirements.lock).

`mail_receiver.py` decides what is sent and whether the answer fits the contract. It sends nothing itself: your test passes functions that call the running application the way the Gateway does, with your stand-in for Authorization. The application can use any language.

| Function | For | Checks |
| --- | --- | --- |
| `check_receiver` | An application that receives email | Destinations and pages, the state, one effect for each delivery, conflicts, deliveries at the same time, limits, attachments, requests without a token or for something else, a closed destination, a restart |
| `check_deliveries` | A mail application | Every body that it sent: schema, size, unchanged repeats, stated lengths |
| `check_parts` | A mail application | The return operation: pieces, digests, the end, other grants, the direction |

```python
from mail_receiver import Answer, check_receiver

def by_grant(call):
    # Tell your stand-in for Authorization what the verification answers, then call your application.
    status, headers, body = send(call.method, ROUTE + call.operation, call.body, token=issue(call))
    return Answer(status, headers, body)

check_receiver(by_grant=by_grant, by_member=by_member, without_token=without_token,
               destination="support", organization="org-a", other_organization="org-b",
               set_open=set_open, restart=restart)
```

All failures are reported together. A check that needs something that you left out is printed as `NOT CHECKED`.

Copy `mail_receiver.py` unchanged, pass your copy of the interface file as `contract`, and note the commit in your repository.

Not covered: how the application verifies a token and what it does when a grant ends during a call, because only your stand-in can show that, and what it does with a message afterwards. The platform's own tests cover the Gateway and Authorization. `python -B selftest.py` shows that the kit accepts a correct application and finds faults.
