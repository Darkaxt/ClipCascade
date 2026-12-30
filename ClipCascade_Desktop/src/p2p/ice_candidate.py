def parse_ice_candidate_line(candidate_line: str) -> dict:
    """
    Parse a full ICE candidate line into its constituent fields.

    Returns a dict with keys:
        foundation, component, protocol, priority,
        ip, port, type,
        raddr, rport, tcptype, generation, ufrag, network-id, network-cost,
        plus any other unrecognized "key value" pairs.

    Example ICE candidate line:
        "candidate:3365442476 1 udp 2113939711 4c76248e-9690-49db-9043-6cd01cc3a9b4.local 59478 typ host generation 0 ufrag HoZP network-cost 999"
    """
    candidate_line = candidate_line.strip()
    tokens = candidate_line.split()

    # 1) Must start with something like "candidate:..."
    if not tokens or not tokens[0].startswith("candidate:"):
        raise ValueError("Not a valid ICE candidate line (must start with 'candidate:').")

    # 2) Basic mandatory fields (RFC 5245)
    #
    #    candidate:<foundation> <component> <protocol> <priority> <ip> <port> typ <candType>
    #    e.g.:
    #    "candidate:3365442476 1 udp 2113939711 192.168.1.10 5000 typ host ..."
    foundation = tokens[0].split(":", 1)[1]
    component = int(tokens[1])
    protocol = tokens[2].lower()
    priority = int(tokens[3])
    ip = tokens[4]
    port = int(tokens[5])

    # Next token should be "typ"
    if tokens[6] != "typ":
        raise ValueError(
            f"Expected 'typ' after port but found '{tokens[6]}' in ICE candidate line."
        )

    candidate_type = tokens[7]

    # 3) Optional fields come after index 8, usually as "key value" pairs
    #    e.g. "raddr 1.2.3.4 rport 1234 tcptype active generation 0 ufrag ABCD network-cost 999"
    extras = {}
    idx = 8
    while idx < len(tokens):
        key = tokens[idx]
        # If there's no "value" after this key, store None and break.
        if idx + 1 >= len(tokens):
            extras[key] = None
            break
        value = tokens[idx + 1]

        # Store it
        extras[key] = value
        idx += 2

    # 4) Pull out commonly known keys if they exist in extras
    raddr = extras.pop("raddr", None)
    rport = extras.pop("rport", None)
    tcptype = extras.pop("tcptype", None)
    generation = extras.pop("generation", None)
    ufrag = extras.pop("ufrag", None)
    network_id = extras.pop("network-id", None)
    network_cost = extras.pop("network-cost", None)

    # 5) Build final dictionary
    candidate_dict = {
        "foundation": foundation,
        "component": component,
        "protocol": protocol,
        "priority": priority,
        "ip": ip,
        "port": port,
        "type": candidate_type,
        "raddr": raddr,
        "rport": rport,
        "tcptype": tcptype,
        "generation": generation,
        "ufrag": ufrag,
        "network-id": network_id,
        "network-cost": network_cost,
        # Put anything else we didn't explicitly handle into 'extras'
        "extras": extras,
    }

    return candidate_dict


def dict_to_ice_candidate_line(candidate_dict: dict) -> str:
    """
    Convert a dictionary of ICE candidate fields back into the ICE candidate line string.

    Expects a dict with at least the following keys:
        - foundation (str)
        - component (int)
        - protocol (str)
        - priority (int)
        - ip (str)
        - port (int)
        - type (str)

    The known optional keys are:
        - raddr, rport, tcptype, generation, ufrag
        - network-id, network-cost
    These will be appended as "key value" pairs if they exist (and are not None).

    Additionally, any leftover entries in candidate_dict["extras"] are appended at the end.

    Returns a line starting with "candidate:..."
    """
    foundation = candidate_dict["foundation"]
    component = candidate_dict["component"]
    protocol = candidate_dict["protocol"]
    priority = candidate_dict["priority"]
    ip = candidate_dict["ip"]
    port = candidate_dict["port"]
    candidate_type = candidate_dict["type"]

    line_parts = [
        f"candidate:{foundation}",
        str(component),
        protocol.lower(),
        str(priority),
        ip,
        str(port),
        "typ",
        candidate_type,
    ]

    # Append known optional fields if present.
    # (Only add if the value is not None)
    if candidate_dict.get("raddr") is not None:
        line_parts += ["raddr", str(candidate_dict["raddr"])]

    if candidate_dict.get("rport") is not None:
        line_parts += ["rport", str(candidate_dict["rport"])]

    if candidate_dict.get("tcptype") is not None:
        line_parts += ["tcptype", str(candidate_dict["tcptype"])]

    if candidate_dict.get("generation") is not None:
        line_parts += ["generation", str(candidate_dict["generation"])]

    if candidate_dict.get("ufrag") is not None:
        line_parts += ["ufrag", str(candidate_dict["ufrag"])]

    if candidate_dict.get("network-id") is not None:
        line_parts += ["network-id", str(candidate_dict["network-id"])]

    if candidate_dict.get("network-cost") is not None:
        line_parts += ["network-cost", str(candidate_dict["network-cost"])]

    # Finally, any 'extras' are appended at the end
    extras = candidate_dict.get("extras", {})
    for k, v in extras.items():
        line_parts.append(str(k))
        if v is not None:
            line_parts.append(str(v))

    return " ".join(line_parts)
