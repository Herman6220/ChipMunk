class Node<T>{
    val:T | null = null;
    next:Node<T> | null = null;
    prev:Node<T> | null = null;

    constructor(public value: T | null){
        this.val = value;
    }
}

export class Queue<T> {
    first = new Node<T>(null);
    last = new Node<T>(null);

    constructor() {
        this.first.next = this.last;
        this.last.prev = this.first;
    }

    push(val: T) {
        const el = new Node<T>(val)
        const lastEl = this.last.prev;
        if(lastEl){
            el.next = lastEl.next;
            lastEl.next = el;
            el.prev = lastEl;
            this.last.prev = el;
        }
    }

    top(){
        if(this.first.next && this.first.next !== this.last){
            return this.first.next.val;
        }
        return null;
    }

    pop() {
        const topEl = this.first.next;
        if(topEl === this.last){
            return null;
        }
        if (topEl) {
            this.first.next = topEl.next;
        }
        return topEl?.val;
    }

    empty(){
        return this.first.next === this.last;
    }
}